package dev.betterrail.mobile

import android.app.Application
import android.content.Context
import androidx.compose.runtime.*
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject

internal fun obj(vararg fields: Pair<String, Any?>) =
    JSONObject().apply { fields.forEach { (k, v) -> put(k, v ?: JSONObject.NULL) } }

internal fun JSONArray.rows() = List(length()) { getJSONObject(it) }

internal data class Space(val id: String, val name: String, val loose: Boolean)

internal data class Chat(
    val id: String,
    val space: Space,
    val title: String,
    val updated: Long = 0,
    val running: Boolean = false,
    val paused: Boolean = false,
    val run: String? = null,
    val queue: Int = 0,
    val question: Boolean = false,
    val model: String = "",
) {
    fun params() = obj("sessionId" to id, "workspaceId" to space.id)

    fun state(s: JSONObject?) =
        if (s == null) this
        else
            copy(
                running = s.optString("execution") == "running",
                paused = s.optBoolean("modelPaused"),
                run = if (s.isNull("runId")) null else s.optString("runId"),
                queue = s.optInt("queuedCount"),
                question = !s.isNull("needsInput"),
            )
}

internal data class Line(
    val label: String,
    val text: String,
    val mine: Boolean = false,
    val done: Boolean = false,
)

internal fun summary(s: JSONObject, w: Space): Chat {
    val id = s.getString("sessionId")
    return Chat(
            id,
            w,
            s.optString("title").ifBlank {
                s.optString("firstPrompt").ifBlank { "Чат · " + id.takeLast(6) }
            },
            s.optLong("updatedAt"),
            s.optBoolean("isStreaming"),
            model = s.optJSONObject("model")?.optString("name").orEmpty(),
        )
        .state(s.optJSONObject("state"))
}

internal fun plan(p: JSONObject): List<Line> = buildList {
    fun items(group: JSONObject, name: String) {
        group.optJSONArray("todos")?.rows()?.forEach {
            val state = it.optString("status")
            add(
                Line(
                    if (state == "in_progress") "$name · В работе" else name,
                    it.optString("title"),
                    done = state == "done",
                )
            )
        }
    }
    items(p, "Без группы")
    p.optJSONArray("groups")?.rows()?.forEach { items(it, it.optString("title", "Задачи")) }
}

internal class RailModel(app: Application) : AndroidViewModel(app) {
    private val device = Device(app)
    private val groups = app.getSharedPreferences("groups", Context.MODE_PRIVATE)
    private val http =
        OkHttpClient.Builder()
            .pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
    private var connection: Job? = null
    private var tunnel: Tunnel? = null
    private var seq = 0L
    private val pending = mutableMapOf<String, CompletableDeferred<JSONObject>>()
    private val slots = kotlinx.coroutines.sync.Semaphore(8)
    private val reload = Mutex()
    private var detail: Job? = null
    private var refreshJob: Job? = null
    private val history = linkedMapOf<Pair<String, Int>, List<Line>>()
    val group = mutableStateMapOf<String, String>()
    val drafts = mutableStateMapOf<String, String>()
    var profile by mutableStateOf(device.profile())
        private set

    var online by mutableStateOf(false)
        private set

    var connectionHint by mutableStateOf("Подключение…")
        private set

    var pairing by mutableStateOf(false)
        private set

    var pin by mutableStateOf("")
        private set

    var error by mutableStateOf<String?>(null)
    var loading by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var spaces by mutableStateOf(listOf<Space>())
        private set

    var chats by mutableStateOf(listOf<Chat>())
        private set

    var current by mutableStateOf<Chat?>(null)
        private set

    var tab by mutableIntStateOf(0)
        private set

    var items by mutableStateOf(listOf<Line>())
        private set

    var partial by mutableStateOf("")
        private set

    var detailLoading by mutableStateOf(false)
        private set

    init {
        groups.all.forEach { (k, v) -> if (v is String) group[k] = v }
        profile?.let { connect(it) }
    }

    fun assign(chat: Chat, label: String) {
        val value = label.trim().take(40)
        group[chat.id] = value
        groups.edit().putString(chat.id, value).apply()
    }

    fun pair(raw: String) {
        if (pairing || profile != null) return
        val inv = runCatching { Invitation.parse(raw.trim()) }.getOrNull()
        if (inv == null) {
            error = "Код недействителен. Создайте новый на ПК."
            return
        }
        pairing = true
        connection =
            viewModelScope.launch {
                try {
                    val id = withContext(Dispatchers.IO) { device.identity(true) }
                    pin = id.code
                    val link = withContext(Dispatchers.IO) { Tunnel(http, id) }
                    tunnel = link
                    try {
                        withContext(Dispatchers.IO) { link.connect(inv.profile, inv) }
                    } finally {
                        link.close()
                        tunnel = null
                    }
                    device.save(inv.profile)
                    profile = inv.profile
                    connect(inv.profile)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    error =
                        "Не удалось связать устройства. Проверьте адрес Relay, время и подтверждение на ПК."
                } finally {
                    pairing = false
                    pin = ""
                }
            }
    }

    fun disconnect() {
        connection?.cancel()
        tunnel?.close()
        if (profile != null) {
            device.clear()
            profile = null
            groups.edit().clear().apply()
            group.clear()
            drafts.clear()
            history.clear()
            chats = emptyList()
            spaces = emptyList()
            select(null)
        }
    }

    private fun connect(p: Profile) {
        connection =
            viewModelScope.launch {
                var retry = 1000L
                while (isActive) {
                    try {
                        val link =
                            withContext(Dispatchers.IO) { Tunnel(http, device.identity(false)) }
                        tunnel = link
                        withContext(Dispatchers.IO) { link.connect(p) }
                        val welcome =
                            withTimeout(15000) { withContext(Dispatchers.IO) { link.receive() } }
                        check(
                            welcome.optString("channel") == "server.welcome" &&
                                welcome.getJSONObject("data").getInt("protocolVersion") >= 151
                        )
                        online = true
                        connectionHint = "Переподключение…"
                        retry = 1000
                        refresh()
                        current?.let { loadPage() }
                        while (isActive) {
                            val msg = withContext(Dispatchers.IO) { link.receive() }
                            if (msg.has("id")) pending.remove(msg.optString("id"))?.complete(msg)
                            else
                                event(
                                    msg.optString("channel"),
                                    msg.optJSONObject("data") ?: continue,
                                )
                        }
                    } catch (e: CancellationException) {
                        if (!isActive) throw e
                    } catch (e: Exception) {
                        connectionHint =
                            when (e) {
                                is javax.net.ssl.SSLException -> "Проверьте сертификат и ключ ПК"
                                else -> "Нет связи · повторяем подключение"
                            }
                    } finally {
                        online = false
                        tunnel?.close()
                        tunnel = null
                        pending.values.toList().forEach { it.completeExceptionally(IOException()) }
                        pending.clear()
                    }
                    delay(retry)
                    retry = minOf(15000, retry * 2)
                }
            }
    }

    private fun update(chat: Chat) {
        if (current?.id == chat.id) current = chat
        chats = chats.map { if (it.id == chat.id) chat else it }
    }

    private fun event(channel: String, data: JSONObject) {
        val id = data.optString("sessionId")
        when (channel) {
            "session.state" -> {
                val old = chats.find { it.id == id } ?: current?.takeIf { it.id == id } ?: return
                val next = old.state(data.optJSONObject("state"))
                update(next)
                if (current?.id == id && old.running && !next.running) loadPage()
            }
            "pi.event" ->
                if (id == current?.id)
                    when (data.optString("type")) {
                        "text_delta" ->
                            if (tab == 0)
                                partial = (partial + data.optString("delta")).takeLast(48000)
                        "message_end",
                        "agent_settled",
                        "agent_end" -> loadPage()
                    }
            "session.created",
            "session.deleted",
            "workspace.created",
            "workspace.removed",
            "project.updated" -> {
                if (channel == "session.deleted" && id == current?.id) select(null)
                refreshJob?.cancel()
                refreshJob =
                    viewModelScope.launch {
                        delay(600)
                        refresh()
                    }
            }
        }
    }

    private suspend fun call(method: String, params: JSONObject = JSONObject()): Any {
        val link = tunnel ?: throw IOException()
        val key = "m${++seq}"
        val reply = CompletableDeferred<JSONObject>()
        slots.acquire()
        try {
            check(link === tunnel && online)
            pending[key] = reply
            withContext(Dispatchers.IO) {
                link.send(obj("id" to key, "method" to method, "params" to params))
            }
            val result = withTimeout(40000) { reply.await() }
            if (!result.optBoolean("ok"))
                throw RemoteError(result.optString("error", "Запрос отклонён").take(260))
            return result.opt("result") ?: JSONObject.NULL
        } finally {
            pending.remove(key)
            slots.release()
        }
    }

    private class RemoteError(message: String) : Exception(message)

    private fun report(e: Exception) {
        if (e is CancellationException && e !is TimeoutCancellationException) throw e
        if (online)
            error = if (e is RemoteError) e.message else "Нет ответа от ПК. Проверьте подключение."
    }

    fun refresh() {
        if (!online) return
        viewModelScope.launch {
            reload.withLock {
                loading = true
                try {
                    val projects = (call("project.list") as JSONArray).rows()
                    val work = coroutineScope {
                        projects
                            .map { p ->
                                async {
                                    val loose = p.optString("kind") == "chats"
                                    (call("workspace.list", obj("projectId" to p.getString("id")))
                                            as JSONArray)
                                        .rows()
                                        .map {
                                            val label =
                                                if (loose) "Личные чаты"
                                                else
                                                    listOf(
                                                            p.optString("name"),
                                                            it.optString("name"),
                                                        )
                                                        .distinct()
                                                        .filter { s -> s.isNotBlank() }
                                                        .joinToString(" / ")
                                            Space(it.getString("id"), label, loose)
                                        }
                                }
                            }
                            .awaitAll()
                            .flatten()
                    }
                    spaces = work
                    val rows = coroutineScope {
                        work
                            .map { w ->
                                async {
                                    (call("session.list", obj("workspaceId" to w.id)) as JSONArray)
                                        .rows()
                                        .map { summary(it, w) }
                                }
                            }
                            .awaitAll()
                            .flatten()
                    }
                    val states =
                        (call("session.stateList") as JSONArray).rows().associateBy {
                            it.optString("sessionId")
                        }
                    chats =
                        rows
                            .map { it.state(states[it.id]?.optJSONObject("state")) }
                            .sortedByDescending { it.updated }
                    current?.let { old ->
                        chats.firstOrNull { it.id == old.id }?.let { current = it }
                    }
                } catch (e: Exception) {
                    report(e)
                } finally {
                    loading = false
                }
            }
        }
    }

    fun select(chat: Chat?, page: Int = 0) {
        current = chat
        tab = page
        partial = ""
        items = history[chat?.id.orEmpty() to page].orEmpty()
        detail?.cancel()
        if (chat != null) loadPage()
    }

    fun loadPage() {
        val chat = current ?: return
        if (!online) return
        val page = tab
        detail?.cancel()
        detail =
            viewModelScope.launch {
                detailLoading = true
                try {
                    val response =
                        call(
                            listOf("session.getMessages", "todo.list", "session.intercom")[page],
                            chat.params(),
                        )
                    ensureActive()
                    val result =
                        when (page) {
                            0 -> {
                                val r = response as JSONObject
                                update(summary(r.getJSONObject("summary"), chat.space))
                                r.getJSONArray("messages").rows().map {
                                    val role = it.optString("role")
                                    val label =
                                        when (role) {
                                            "user" -> "Вы"
                                            "assistant" -> "Агент"
                                            "toolResult" -> it.optString("toolName", "Инструмент")
                                            else -> "Система"
                                        }
                                    Line(label, it.optString("content"), role == "user")
                                }
                            }
                            1 -> plan(response as JSONObject)
                            else ->
                                (response as JSONArray).rows().map {
                                    val incoming = it.getBoolean("incoming")
                                    val peer = it.optString("peer")
                                    Line(
                                        if (incoming) "$peer → сюда" else "Отсюда → $peer",
                                        it.optString("text"),
                                        !incoming,
                                    )
                                }
                        }
                    if (page == 0) partial = ""
                    items = result
                    history[chat.id to page] = result
                    while (history.size > 8) history.remove(history.keys.first())
                } catch (e: Exception) {
                    report(e)
                } finally {
                    detailLoading = false
                }
            }
    }

    private fun action(block: suspend () -> Unit) {
        if (!online || busy) return
        busy = true
        viewModelScope.launch {
            try {
                block()
            } catch (e: Exception) {
                report(e)
            } finally {
                busy = false
            }
        }
    }

    fun create(space: Space?) = action {
        val res =
            (if (space == null) call("chat.create")
            else call("session.create", obj("workspaceId" to space.id)))
                as JSONObject
        val where =
            space ?: Space(res.getJSONObject("workspace").getString("id"), "Личные чаты", true)
        select(Chat(res.getString("sessionId"), where, "Новый чат"))
        refresh()
    }

    fun send(chat: Chat) = action {
        val text = drafts[chat.id].orEmpty()
        if (text.isBlank()) return@action
        val result = call("session.nudge", chat.params().put("text", text)) as JSONObject
        if (result.optString("disposition") == "needs_input") error = "Агент ждёт ответа на ПК."
        else {
            if (drafts[chat.id] == text) drafts.remove(chat.id)
            if (current?.id == chat.id) loadPage()
        }
    }

    fun control(chat: Chat, stop: Boolean) = action {
        val p = obj("sessionId" to chat.id)
        if (stop) call("session.abort", p)
        else
            call(
                "session.toggleModelPause",
                p.put("runId", chat.run ?: JSONObject.NULL).put("paused", !chat.paused),
            )
        refresh()
    }

    override fun onCleared() {
        tunnel?.close()
        http.connectionPool.evictAll()
    }
}
