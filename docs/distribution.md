# Публикация QuestDrop для macOS

## Установка и выпуск с сайта

`make installer` собирает `dist/QuestDrop-local.pkg` для локальной проверки.
Пакет содержит QuestDrop.app для Apple Silicon и Intel, сервер HTTPS и веб-плеер.
Мастер установки копирует приложение в `/Applications`. macOS может отклонить
этот локальный пакет при скачивании, поскольку у него нет Developer ID и
нотариального билета Apple.

Для публичного выпуска установите в Keychain сертификаты **Developer ID Application**
и **Developer ID Installer** и проверьте наличие их закрытых ключей. Создайте
профиль для нотариального сервиса интерактивно через
`xcrun notarytool store-credentials questdrop-release`. Ключи и пароль остаются
вне репозитория. Запустите сборку с именами своих сертификатов и профиля.

```sh
QUESTDROP_DEVELOPER_ID_APP='Developer ID Application: Your Name (TEAMID)' \
QUESTDROP_DEVELOPER_ID_INSTALLER='Developer ID Installer: Your Name (TEAMID)' \
QUESTDROP_NOTARY_PROFILE=questdrop-release \
make release
```

Выпуск подписывает приложение и встроенный сервер с Hardened Runtime, подписывает
пакет, отправляет его в Apple и прикрепляет нотариальный билет. Публикуйте
`dist/QuestDrop.pkg` и `dist/QuestDrop.pkg.sha256` после проверки установки
скачанного пакета на чистом Mac. Правила подписи описаны в
[документации Apple](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/).

Установщик включает HTTP-плеер, локальный сервер HTTPS и поддержку MP4/M4V/WebM
в пределах кодеков браузера Quest. Для MKV требуются отдельно установленные
FFmpeg и FFprobe. Для WebXR на Quest нужен доверенный HTTPS. Настройка
доверенного сертификата описана в [README](../README.md).
Установленная версия показывает локальный адрес и QR-код, использует веб-ресурсы
из подписанного пакета и не выполняет регистрацию в PC Quest.

## Страница скачивания

Для приватного репозитория исходников создайте отдельный публичный репозиторий
для скачивания. Включите [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)
из корня основной ветки с одним `index.html`. Добавьте пакет и SHA-256 в
[GitHub Release](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases).
На странице укажите минимальную версию macOS и ссылку
`https://github.com/<owner>/<repo>/releases/latest/download/QuestDrop.pkg`.
При открытых исходниках можно использовать основной репозиторий для обеих задач.
[Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)
подходит для отдельного HTML, а пакет можно оставить в GitHub Releases.

## Mac App Store

1. Вступите в [Apple Developer Program](https://developer.apple.com/programs/whats-included/),
   зарегистрируйте идентификатор приложения в своём Team и создайте приложение
   для macOS в [App Store Connect](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-a-new-app).
   Используйте этот же bundle ID в Store-сборке.
2. Подготовьте macOS App target в Xcode и отдельную конфигурацию Store.
   Включите App Sandbox, входящие сетевые соединения и доступ на чтение только
   для выбранных пользователем файлов. Встроенному TLS-процессу настройте
   наследование sandbox либо перенесите TLS в процесс приложения. Проверьте
   локальную передачу по IPv6 и доступ к видео и явно выбранным субтитрам
   из sandbox. Проверка IPv6 нужна до подачи: текущий LAN-фильтр рассчитан
   на IPv4. Для первого Store-выпуска можно ограничить заявленные форматы
   MP4/M4V/WebM и отключить поиск FFmpeg в системных каталогах, внешнюю
   настройку PC Quest и LaunchAgent. См.
   [App Sandbox](https://developer.apple.com/documentation/xcode/configuring-the-macos-app-sandbox)
   и [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/).
3. Подготовьте иконку, скриншоты, описание, URL поддержки и политики
   конфиденциальности, заполните App Privacy, возрастной рейтинг и
   [сведения об использовании шифрования](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/).
   В примечаниях для ревью укажите, что получатель работает в браузере Quest
   в той же сети, и приложите шаги проверки с небольшим тестовым видео.
4. Сделайте Archive в Xcode, выберите дистрибуцию в App Store Connect
   и [загрузите сборку](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/).
   Проверьте её на чистом Mac и с Quest, затем выберите билд в App Store Connect
   и отправьте на App Review. Пакет от `make release` предназначен для сайта.

## Границы сетевого доступа

Mac и Quest должны быть в одной приватной IPv4-подсети. Используйте доверенную
локальную сеть, не пробрасывайте порты 43210/43212 и не проксируйте плеер наружу.
HTTP передаёт код сопряжения, cookie и видео открытым текстом. Доверенный HTTPS
шифрует соединение. QR содержит адрес плеера. Файл доступен только сопряжённому
устройству, которому он назначен на Mac. Кнопка удаления устройства отзывает
доступ. Страница загрузки и установщик не требуют подключения к серверу Mac.
