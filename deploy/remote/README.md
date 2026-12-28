# BetterRail Remote · R9.1

Android → ваш nginx-proxy → Relay ← ПК с BetterRail. Обе стороны подключаются сами по WSS. Внутри соединения — отдельный TLS 1.3 с проверкой ключей ПК и телефона. На ПК остаётся существующий BetterRail R8.1. Для Android установите APK из той же версии, что и хост Remote. Termux для APK не требуется.

## 1. Сервер с уже работающим nginx-proxy

Нужны Git, Docker Compose v2 и OpenSSL. DNS поддомена должен указывать на ваш nginx. Используйте обычного пользователя с правом запуска Docker. Рекомендуется отдельная сеть nginx и Relay без посторонних контейнеров.

```bash
git clone --branch betterrail/r9 --single-branch --filter=blob:none --sparse \
  https://github.com/NotSoNymos/betterrail.git betterrail-server
cd betterrail-server
git sparse-checkout set deploy/remote
cd deploy/remote
docker network ls
id -u
id -g
cp -n compose.manual.yaml compose.local.yaml
nano compose.local.yaml
```

В локальном файле вручную замените четыре значения.

| Поле | Что вписать |
|---|---|
| x-domain | Поддомен Relay без https и пути |
| x-mail | Ваша почта для ACME |
| services.relay.user | UID:GID владельца файла host_token из id выше |
| networks.proxy.name | Имя внешней сети, к которой подключён nginx-proxy |

Остальные переменные берут домен и почту из этих полей через YAML anchors. Порт 8080 доступен внутри Docker. Не добавляйте ports, второй nginx или проброс порта 24242. Прокси должен передавать WebSocket Upgrade, Authorization и X-BR-Route. Не записывайте эти заголовки в журналы. Убедитесь, что nginx не заменяет Authorization своей Basic Auth.

### Создание служебного ключа

Однократно из deploy/remote выполните следующие команды. Режим noclobber предотвращает случайную перезапись. При существующем файле сохраните текущий ключ.

```bash
(umask 077; set -C; openssl rand -hex 32 > host_token)
chmod 600 host_token
grep -Eq '^[0-9a-f]{64}$' host_token && echo OK
pwd
```

Это 32 случайных байта для регистрации хоста на Relay. Ключи самого сквозного соединения создаются отдельно на ПК и в Android Keystore. Телефону host_token не передаётся. Не публикуйте его в Git или переменных контейнера.

### Запуск

```bash
docker compose -f compose.yaml -f compose.local.yaml config -q &&
docker compose -f compose.yaml -f compose.local.yaml up -d --build
docker compose -f compose.yaml -f compose.local.yaml ps
curl -fsS -o /dev/null -w '%{http_code}\n' https://relay.example.org/healthz
```

Ожидается 204 после выдачи сертификата. Подставьте свой домен. Если из дома адрес недоступен, настройте локальную DNS-запись того же имени на LAN-адрес nginx. Проверка healthz подтверждает доступ к Relay, но ещё не сопряжение с ПК.

При обновлении выполните git pull --ff-only и повторите команды запуска. compose.local.yaml, host_token, lan.key и lan.crt исключены из Git и контекста сборки. Не пересоздавайте ключ при каждом обновлении.

## 2. ПК с BetterRail

На Arch нужны Node.js 22.18+ (проверено на 24), npm и OpenSSL 3. Скопируйте ключ по SSH с сервера. Используйте путь, показанный выше командой pwd, и свой домен.

```bash
mkdir -p ~/.local/opt
cd ~/.local/opt
git clone --branch betterrail/r9 --single-branch --filter=blob:none --sparse \
  https://github.com/NotSoNymos/betterrail.git betterrail-r9
cd betterrail-r9
git sparse-checkout set deploy/remote
cd deploy/remote
npm ci --ignore-scripts
(umask 077; scp user@server:/полный/путь/deploy/remote/host_token ./host_token)
node remote.mjs init wss://relay.example.org ./host_token
node remote.mjs host 24242
```

Проверьте фактический порт в выводе BetterRail, при занятом порте он выбирает другой. Движок должен слушать только localhost. Пример из каталога проекта — `betterrail --live --host 127.0.0.1 --port 24242 .`. Не используйте для Remote порт другого сервиса.

Вместо ручного host после инициализации можно включить службу пользователя. Остановите ручной host, затем из deploy/remote выполните:

```bash
install -Dm644 betterrail-remote.service ~/.config/systemd/user/betterrail-remote.service
systemctl --user daemon-reload
systemctl --user enable --now betterrail-remote
```

Файл рассчитан на путь клонирования выше, /usr/bin/node и порт 24242. Для обновления ПК используйте git pull --ff-only, npm ci --ignore-scripts и systemctl --user restart betterrail-remote.

## 3. Телефон

1. Установите BetterRail Mobile на Android 10 или новее. Откройте экран сканирования.
2. Во втором терминале на ПК из deploy/remote запустите `node remote.mjs invite`.
3. Отсканируйте весь QR в течение минуты. Расширьте терминал, если строки переносятся. Можно использовать invite --text и ручной ввод строки br9: по доверенному каналу.
4. Введите на ПК 12 символов с экрана телефона без пробелов. Не подтверждайте чужие запросы.
5. Сверьте список чатов и откройте существующую сессию. При смене сети приложение подключается повторно. Команды при обрыве автоматически не повторяются.

`node remote.mjs devices` показывает устройства. Команда `node remote.mjs revoke 012345abcdef` с идентификатором телефона удаляет разрешение и разрывает активное соединение при следующей проверке списка (раз в секунду). Уже запущенные задачи продолжают работать. «Забыть ПК» удаляет локальный ключ, но запись на ПК нужно отозвать отдельно.

## Альтернатива — Relay на ПК

Вместо первого раздела скачайте deploy/remote на обе машины. На ПК из него выполните:

```bash
cp -n .env.example .env
nano .env
(umask 077; set -C; openssl rand -hex 32 >host_token)
(umask 077; test ! -e lan.key && test ! -e lan.crt && \
 openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
 -subj /CN=relay.internal -addext subjectAltName=DNS:relay.internal -keyout lan.key -out lan.crt)
docker compose -f compose.yaml -f compose.lan.yaml up -d --build
```

Укажите в .env реальные RELAY_UID, RELAY_GID и RELAY_LAN_IP компьютера. Ограничьте доступ к порту 18080 только сервером nginx с учётом правил Docker. Не публикуйте его в интернете. На сервер передайте по SSH только публичный lan.crt. На сервере скопируйте .env.example в .env, укажите RELAY_LAN_IP ПК, сделайте локальную копию compose.manual.yaml и отредактируйте её как выше. Команда запуска адаптера на сервере:

```bash
docker compose -f compose.edge.yaml -f compose.local.yaml up -d --build
```

Выполните раздел 2 без повторного клонирования и копирования токена. Адаптер проверяет сертификат ПК через TLS 1.3. До истечения lan.crt через 365 дней обновите пару ключей и публичную копию сертификата на сервере и пересоздайте контейнеры. Внешним сертификатом управляет ваш nginx.

## Границы доступа

Клиент Android работает через ограниченный набор методов чатов, TODO и Intercom. Он не получает прямого доступа к терминалу через этот протокол. Промпты способны запускать команды от имени агента. Считайте сопряжённое устройство доверенным. Отдельно сопряжённый браузерный клиент предыдущего выпуска (node remote.mjs pair и open) имеет полный доступ, включая терминал. Внешняя аналитика и обращения движка к провайдерам не проходят через Relay.

Relay видит маршруты и объёмы трафика, может прервать связь. Защита не покрывает заражённый ПК или разблокированный телефон. Ключи ПК и конфигурация находятся в ~/.config/betterrail-remote или BR_HOME. Агенты с правами текущего пользователя могут читать эти файлы. На Android конфигурация хранится в приватном каталоге приложения, закрытый ключ создаётся в Android Keystore. Резервное копирование отключено.

Предварительный выпуск без независимого аудита. Локальные тесты транспорта — npm test.
