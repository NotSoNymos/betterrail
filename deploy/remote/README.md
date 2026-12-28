# BetterRail Remote · R9.2.1 preview

Телефон и ПК открывают исходящие соединения к [вашему Relay](https://github.com/NotSoNymos/betterrail-relay#readme). Сначала установите Relay и проверьте HTTPS /healthz. Движок R8.1 может остаться в ~/.local/opt. Оставьте его на 127.0.0.1 и проверьте фактический порт в выводе запуска. Пример для каталога проекта — `betterrail --live --host 127.0.0.1 --port 24242 .`. Не используйте для Remote порт другого сервиса.

## Установка на Arch Linux

Нужны Node.js 22.18+ в /usr/bin/node, npm, Git и OpenSSL 3. С R9.1 остановите старый пользовательский сервис и все ручные процессы host. Старые разрешения не импортируйте. Замените host_token на сервере и свяжите устройства заново. Для нового ПК начните отсюда.

```bash
mkdir -p ~/.local/opt
cd ~/.local/opt
git clone --filter=blob:none --sparse https://github.com/NotSoNymos/betterrail.git betterrail-r92
cd betterrail-r92
git sparse-checkout set deploy/remote
cd deploy/remote
npm ci --omit=dev --ignore-scripts && npm audit --omit=dev
sudo useradd --system --user-group --home-dir /var/lib/betterrail-remote --shell /usr/bin/nologin betterrail-remote
sudo install -d -m 700 -o betterrail-remote -g betterrail-remote /var/lib/betterrail-remote
sudo install -d -m 755 /opt/betterrail-remote
sudo install -m 644 *.mjs package*.json scan.html /opt/betterrail-remote/
sudo cp -R node_modules /opt/betterrail-remote/
sudo chown -R root:root /opt/betterrail-remote
sudo chmod -R go-w,a+rX /opt/betterrail-remote
sudo install -m 644 betterrail-remote.service /etc/systemd/system/
sudo systemctl daemon-reload
```

Используйте доверенный checkout. Каталог кода и зависимости принадлежат root. Не давайте агенту sudo, членство в docker или доступ к учётной записи службы. Укажите нужный порт в ExecStart, если он отличается от 24242, и повторите daemon-reload. Функция ниже действует в текущем терминале. Выполняйте её из доверенного окружения.

```bash
brremote() {
  sudo -u betterrail-remote env BR_HOME=/var/lib/betterrail-remote /usr/bin/node /opt/betterrail-remote/remote.mjs "$@"
}
sudo -v
ssh user@server 'cat /полный/путь/betterrail-relay/host_token' | brremote init wss://relay.example.org /dev/stdin
sudo systemctl enable --now betterrail-remote
sudo systemctl status betterrail-remote
brremote projects 24242
```

Если Relay на ПК, замените SSH-команду до вертикальной черты на `cat /полный/путь/host_token`. При обновлении выполните git pull --ff-only, npm ci и audit, остановите службу, замените код и node_modules в /opt, обновите unit и перезапустите службу. Не повторяйте useradd и init.

## Телефон и права

Возьмите ID из первого поля вывода projects. Список задаётся через запятую без пробелов. Явное значение `'*'` включает также будущие проекты.

```bash
brremote invite developer PROJECT_ID
brremote devices
```

Откройте [Android R9.2.1](https://github.com/NotSoNymos/betterrail-mobile#readme), разблокируйте, сканируйте QR за 60 секунд. Проверьте надпись Mobile и введите 12 символов с телефона на ПК. Не пересылайте QR и не записывайте терминал. Устройство действует 30 дней. До 16 активных устройств, один туннель на устройство, максимум час до переподключения. Повторное сопряжение выполняйте после отзыва и «Забыть ПК».

| Роль | Возможности в выбранных проектах |
|---|---|
| viewer по умолчанию | История, статусы, TODO и Intercom. В переписке и выводе инструментов могут быть секреты и сообщения других проектов |
| operator | Также пауза, продолжение и остановка. Продолжение может запустить ранее поставленные в очередь действия |
| developer | Создание сессий и прямая отправка промптов агенту без подтверждения на ПК. Создание чата без проекта требует всех проектов |

```bash
brremote grant DEVICE_ID operator PROJECT_ID
brremote grant DEVICE_ID developer PROJECT_ID
brremote revoke DEVICE_ID
brremote revoke-all
```

Это независимые команды. DEVICE_ID показывает devices. Новое приглашение developer сразу разрешает прямую отправку. Для чтения замените developer на viewer. Чтобы включить прямую отправку на телефоне с прежними правами R9.2, обновите службу и приложение, затем один раз выполните `brremote grant DEVICE_ID developer PROJECT_ID`. Повторять сопряжение не нужно. Проверьте `directPrompts: true` в выводе devices. До обновления прав старые разрешения developer по-прежнему требуют `brremote approve DEVICE_ID`. Смена роли на viewer или operator отключает отправку.

Сообщения можно отправлять подряд, в том числе во время работы агента. Лимит на устройство допускает серию до пяти сообщений и восстанавливается на одно сообщение в секунду. При превышении телефон сохраняет текст для ручной повторной отправки. Промпты с ведущим слешем запрещены. Фильтр проектов ограничивает RPC. Владелец разблокированного телефона с ролью developer может поручать агенту действия со всеми правами агента. Для изоляции запускайте движок и инструменты в отдельной среде с минимальными правами. Локальный движок доступен другим процессам ПК. Доверяйте только защищённой машине.

Права перечитываются раз в секунду. Изменение или отзыв закрывает туннель, ранее начатые операции продолжаются. При потере телефона отзовите его. Для экстренной остановки используйте `sudo systemctl stop betterrail-remote`. Журнал /var/lib/betterrail-remote/security.log содержит время, событие и короткий ID, хранится одна предыдущая копия примерно по 1 МиБ. События ограничены по частоте. Для замены служебного ключа следуйте инструкции Relay и передайте новый ключ так же через SSH в `brremote rotate /dev/stdin`, затем выполните `sudo systemctl restart betterrail-remote`. Если раскрыт ключ самого ПК, остановите службу, отзовите все устройства и инициализируйте новую идентичность.

Браузер выключен. Для временного полного доступа к движку необходимы одновременно host с аргументами `24242 --allow-browser` и отдельное `brremote invite-browser`. Браузерное разрешение на час обходит роли и согласование промптов. Не включайте его для обычной работы.

## Опционально — TPM2 и systemd

Это защита файла ключа ПК в выключенном состоянии. Во время работы ключ доступен процессу службы. host_token и записи устройств защищены правами Linux. Проверьте поддержку systemd-creds и TPM2, подготовьте план повторного сопряжения при сбросе TPM.

```bash
sudo systemd-creds has-tpm2
sudo install -d -m 700 /etc/credstore.encrypted
sudo systemd-creds encrypt --with-key=tpm2 --name=identity.json /var/lib/betterrail-remote/host/identity.json /etc/credstore.encrypted/betterrail.cred
sudo systemctl edit betterrail-remote
```

Вставьте в drop-in и перезапустите службу.

```ini
[Service]
LoadCredentialEncrypted=identity.json:/etc/credstore.encrypted/betterrail.cred
```

```bash
sudo systemctl restart betterrail-remote
sudo systemctl status betterrail-remote
sudo systemd-run --pty --wait --collect -p User=betterrail-remote -p LoadCredentialEncrypted=identity.json:/etc/credstore.encrypted/betterrail.cred --setenv=BR_HOME=/var/lib/betterrail-remote /usr/bin/node /opt/betterrail-remote/remote.mjs invite viewer PROJECT_ID
```

После проверки подключения с TPM удалите исходный открытый файл `sudo rm /var/lib/betterrail-remote/host/identity.json` и учтите резервные копии. Для новых приглашений используйте показанный systemd-run. Остальные команды управления работают через brremote.

## Проверка

Из deploy/remote выполните `npm test` и `BR_RELAY_DIR=/путь/к/betterrail-relay npm run test:integration` с доверенной локальной копией Relay после npm ci в обоих каталогах.
