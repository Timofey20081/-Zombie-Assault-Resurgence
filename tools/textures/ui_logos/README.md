# Русские логотипы и иконки компаний (ui_textures)

36 текстур RGBA32 (логотипы `*_Logo`, иконки `bounties_vendor_*_icon` и `bounty_icon_vendor_*`)
в том виде, в каком их видит UnityPy (`Texture2D.image`). Собрать патч под новый билд игры:

    python za_texpatch2.py <ui_textures_assets_res_medium_*.bundle> ui_logos out.bundle logos.zap

Имя бандла и хеши (`Orig`/`New`) потом прописать в `installer/full/Installer.cs` (константа `UI`).
Если игра поменяет размер или формат какой-то из текстур, скрипт остановится на `assert`.
