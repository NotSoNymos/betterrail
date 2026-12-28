package dev.betterrail.mobile

import java.io.*
import java.net.*
import java.security.*
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.*
import kotlin.concurrent.thread
import okhttp3.*
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject

internal const val ALPN = "br-mobile/1"
private val keyPattern = Regex("[0-9a-f]{64}")

internal fun ByteArray.sha() = toByteString().sha256().hex()

internal fun String.hash() = toByteArray().sha()

internal data class Profile(val relay: String, val pin: String, val route: String) {
    init {
        val uri = URI(relay)
        require(
            uri.scheme == "wss" &&
                !uri.host.isNullOrBlank() &&
                uri.userInfo == null &&
                uri.rawPath.isNullOrEmpty() &&
                uri.query == null &&
                uri.fragment == null
        )
        require(keyPattern.matches(pin) && keyPattern.matches(route))
    }
}

internal data class Invitation(val profile: Profile, val secret: String, val expires: Long) {
    companion object {
        fun parse(qr: String): Invitation {
            require(qr.startsWith("br9:") && qr.length <= 2048)
            val a =
                JSONArray(
                    String(java.util.Base64.getUrlDecoder().decode(qr.drop(4)), Charsets.UTF_8)
                )
            val secret = a.getString(2)
            val expires = a.getLong(3)
            require(
                keyPattern.matches(secret) && expires - System.currentTimeMillis() in 1..120000L
            )
            return Invitation(
                Profile(a.getString(0), a.getString(1), ("access:" + secret).hash()),
                secret,
                expires,
            )
        }
    }
}

internal class Identity(val key: PrivateKey, val cert: X509Certificate) : X509ExtendedKeyManager() {
    val code
        get() = cert.encoded.sha().take(12)

    override fun chooseClientAlias(
        types: Array<out String>?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ) = "device"

    override fun chooseEngineClientAlias(
        types: Array<out String>?,
        issuers: Array<out Principal>?,
        engine: SSLEngine?,
    ) = "device"

    override fun getClientAliases(type: String?, issuers: Array<out Principal>?) = arrayOf("device")

    override fun getCertificateChain(alias: String?) = arrayOf(cert)

    override fun getPrivateKey(alias: String?) = key

    override fun chooseServerAlias(
        type: String?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? = null

    override fun getServerAliases(type: String?, issuers: Array<out Principal>?): Array<String>? =
        null
}

private class HostPin(val pin: String) : X509TrustManager {
    override fun getAcceptedIssuers() = emptyArray<X509Certificate>()

    override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
        throw CertificateException()
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
        val cert = chain.firstOrNull() ?: throw CertificateException()
        if (cert.encoded.sha() != pin) throw CertificateException("Host key changed")
        cert.checkValidity()
    }
}

// The socket pair only carries ciphertext between Android's TLS provider and OkHttp.
// No local port remains open after constructing the pair.
private fun socketPair(): Pair<Socket, Socket> {
    val address = InetAddress.getByName("127.0.0.1")
    return ServerSocket(0, 1, address).use { listener ->
        listener.soTimeout = 3000
        val client = Socket(address, listener.localPort)
        try {
            val peer = listener.accept()
            if (peer.port != client.localPort) {
                peer.close()
                throw IOException()
            }
            client.tcpNoDelay = true
            peer.tcpNoDelay = true
            client to peer
        } catch (e: Exception) {
            client.close()
            throw e
        }
    }
}

internal class Tunnel(private val http: OkHttpClient, private val identity: Identity) : Closeable {
    private val ready = CountDownLatch(1)
    private val pair = socketPair()
    private val raw = pair.first
    private val bridge = pair.second
    @Volatile private var closed = false
    @Volatile private var web: WebSocket? = null
    private lateinit var session: SSLSocket
    private lateinit var input: DataInputStream
    private lateinit var output: DataOutputStream

    fun connect(p: Profile, invite: Invitation? = null) {
        check(!closed)
        val route = invite?.secret?.hash() ?: p.route
        val request =
            Request.Builder().url(p.relay + "/v1/client").header("X-BR-Route", route).build()
        val ws =
            http.newWebSocket(
                request,
                object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (text == "ready" && ready.count > 0) ready.countDown() else close()
                    }

                    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                        if (bytes.size > 262144 || ready.count != 0L) {
                            close()
                            return
                        }
                        try {
                            bytes.write(bridge.getOutputStream())
                        } catch (_: IOException) {
                            close()
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) =
                        close()

                    override fun onFailure(
                        webSocket: WebSocket,
                        t: Throwable,
                        response: Response?,
                    ) = close()
                },
            )
        web = ws
        if (closed) ws.cancel()
        check(ready.await(14, TimeUnit.SECONDS) && !closed)
        thread(name = "br-ciphertext", isDaemon = true) {
            try {
                val buf = ByteArray(16384)
                val src = bridge.getInputStream()
                while (!closed) {
                    val n = src.read(buf)
                    if (n < 0 || !ws.send(buf.toByteString(0, n))) break
                }
            } catch (_: IOException) {} finally {
                close()
            }
        }
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(arrayOf(identity), arrayOf(HostPin(p.pin)), null)
        val tls = ctx.socketFactory.createSocket(raw, "betterrail", 443, true) as SSLSocket
        tls.soTimeout = 12000
        tls.enabledProtocols = arrayOf("TLSv1.3")
        tls.sslParameters = tls.sslParameters.apply { applicationProtocols = arrayOf(ALPN) }
        tls.startHandshake()
        check(
            tls.applicationProtocol == ALPN &&
                tls.session.peerCertificates.first().encoded.sha() == p.pin
        )
        session = tls
        input = DataInputStream(BufferedInputStream(tls.inputStream))
        output = DataOutputStream(tls.outputStream)
        if (invite != null) {
            tls.soTimeout =
                (invite.expires - System.currentTimeMillis()).coerceIn(1, 120000).toInt()
            output.writeBytes(invite.secret)
            output.flush()
            check(input.readUnsignedShort() == 0x4f4b)
            output.writeBytes("ACK")
            output.flush()
            // The host tears down the pair after the acknowledgement reaches it.
            tls.soTimeout = 2000
            runCatching { input.read() }
        } else tls.soTimeout = 15000
    }

    @Synchronized
    fun send(json: JSONObject) {
        val bytes = json.toString().toByteArray()
        require(bytes.size in 1..262144)
        output.writeInt(bytes.size)
        output.write(bytes)
        output.flush()
    }

    fun receive(): JSONObject {
        val count = input.readInt()
        session.soTimeout = 30000
        require(count in 1..16777216)
        val bytes = ByteArray(count)
        input.readFully(bytes)
        session.soTimeout = 0
        return JSONObject(String(bytes, Charsets.UTF_8))
    }

    override fun close() {
        closed = true
        ready.countDown()
        runCatching { raw.close() }
        runCatching { bridge.close() }
        web?.cancel()
    }
}
