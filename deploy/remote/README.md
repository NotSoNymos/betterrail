# BetterRail Remote · R9.1

Android → ваш nginx-proxy → Relay ← ПК с BetterRail. Обе стороны подключаются сами по WSS. Внутри соединения — отдельный TLS 1.3 с проверкой ключей ПК и телефона. На ПК остаётся существующий BetterRail R8.1. Для Android установите APK из той же версии, что и хост Remote. Termux для APK не требуется.

## Перед установкой

Сначала разверните [betterrail-relay](https://github.com/NotSoNymos/betterrail-relay#readme) на сервере с nginx-proxy и дождитесь HTTP 204 от /healthz. Здесь находится только клиент для ПК. Для Android используйте [betterrail-mobile](https://github.com/NotSoNymos/betterrail-mobile#readme).

## Установка на ПК

На Arch нужны Node.js 22.18+ (проверено на 24), npm и OpenSSL 3. Скопируйте ключ по SSH с сервера. Используйте путь, показанный на сервере командой pwd, и свой домен.

```bash
mkdir -p ~/.local/opt
cd ~/.local/opt
git clone --branch betterrail/r9 --single-branch --filter=blob:none --sparse \
  https://github.com/NotSoNymos/betterrail.git betterrail-r9
cd betterrail-r9
git sparse-checkout set deploy/remote
cd deploy/remote
npm ci --ignore-scripts
(umask 077; scp user@server:/полный/путь/betterrail-relay/host_token ./host_token)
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

## Сопряжение телефона

1. Установите [BetterRail Mobile](https://github.com/NotSoNymos/betterrail-mobile) на Android 10 или новее. Откройте экран сканирования.
2. Во втором терминале на ПК из deploy/remote запустите `node remote.mjs invite`.
3. Отсканируйте весь QR в течение минуты. Расширьте терминал, если строки переносятся. Можно использовать invite --text и ручной ввод строки br9: по доверенному каналу.
4. Введите на ПК 12 символов с экрана телефона без пробелов. Не подтверждайте чужие запросы.
5. Сверьте список чатов и откройте существующую сессию. При смене сети приложение подключается повторно. Команды при обрыве автоматически не повторяются.

`node remote.mjs devices` показывает устройства. Команда `node remote.mjs revoke 012345abcdef` с идентификатором телефона удаляет разрешение и разрывает активное соединение при следующей проверке списка (раз в секунду). Уже запущенные задачи продолжают работать. «Забыть ПК» удаляет локальный ключ, но запись на ПК нужно отозвать отдельно.

## Границы доступа

Клиент Android работает через ограниченный набор методов чатов, TODO и Intercom. Он не получает прямого доступа к терминалу через этот протокол. Промпты способны запускать команды от имени агента. Считайте сопряжённое устройство доверенным. Отдельно сопряжённый браузерный клиент предыдущего выпуска (node remote.mjs pair и open) имеет полный доступ, включая терминал. Внешняя аналитика и обращения движка к провайдерам не проходят через Relay.

Relay видит маршруты и объёмы трафика, может прервать связь. Защита не покрывает заражённый ПК или разблокированный телефон. Ключи ПК и конфигурация находятся в ~/.config/betterrail-remote или BR_HOME. Агенты с правами текущего пользователя могут читать эти файлы. На Android конфигурация хранится в приватном каталоге приложения, закрытый ключ создаётся в Android Keystore. Резервное копирование отключено.

Предварительный выпуск без независимого аудита. Локальные тесты транспорта — npm test.

## Проверка взаимодействия с Relay

Для обычной установки эти шаги не нужны. Для интеграционных тестов в каталоге deploy/remote укажите путь к доверенной локальной копии сервера с установленными зависимостями.

```bash
npm ci --ignore-scripts
npm test
git clone https://github.com/NotSoNymos/betterrail-relay.git "$HOME/betterrail-relay"
npm --prefix "$HOME/betterrail-relay" ci --ignore-scripts
BR_RELAY_DIR="$HOME/betterrail-relay" npm run test:integration
```
