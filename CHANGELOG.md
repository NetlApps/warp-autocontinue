# WARP AutoContinue — история версий

## 1.1.0 — 05.12.2026

- Переносимый установщик `install.ps1`: сам находит WG Tunnel, OpenCode, Node.js и создаёт `config.json` под новую машину.
- Установка без прав администратора в `%LOCALAPPDATA%\WARP AutoContinue`, ярлыки, автозапуск и запись в «Программы и компоненты».
- Переносимый Node.js скачивается автоматически, если в системе нет Node.js 22+ с `node:sqlite`.
- OTA-обновления через GitHub Releases: автопроверка, SHA256, скачивание, установка и перезапуск.
- Кнопка «Проверить обновления» в окне WARP AutoContinue и пункт в меню трея.
- `--detect-json`, `--update-check`, `--update` в CLI.
- Автоопределение путей WG Tunnel, OpenCode, генератора WARP и Node.js; жёсткие пути `C:\Users\...` удалены.
- Обновление генератора WARP вместе с ботом; `configs`, история и настройки WG Tunnel сохраняются.
- `build-release.ps1` собирает ZIP, считает SHA256 и публикует релиз в GitHub.
- `uninstall.ps1` удаляет приложение, ярлыки, автозапуск и записи реестра, не трогая туннели WG Tunnel.
