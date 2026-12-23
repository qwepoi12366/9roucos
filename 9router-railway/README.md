# 9router (patched) on Railway

بسته‌ی استقرار ۹router نسخه‌ی 0.6.3 با تمام تغییرات محلی، برای اجرا روی Railway یا هر میزبان Docker.

## این بسته چیست

- `Dockerfile` — ایمیج: Node 24 + `9router@0.6.3` (نسخه‌ی پین‌شده از npm) + لایه‌ی پچ‌ها
- `patched/` — فایل‌های پچ‌شده که عیناً از نصب محلی کپی شده‌اند (باید همان نسخه 0.6.3 باشد):
  - `app/custom-server.js` — سیم‌کشی حذف تینکینگ + سقف `max_tokens: 32768` + peek مدل
  - `app/.next-cli-build/server/chunks/3445.js` و `static/chunks/7648-*.js` — تب داشبورد
  - ۳۱ فایل `*.html` پیش‌رندر (`server/app/dashboard…` و `server/route-cache/APP_PAGE/…`) — تب در رفرش عادی
  - `server/chunks/6457.js` — پاس‌دادن `--protocol` به cloudflared (روی Railway بی‌استفاده، ولی بی‌ضرر)
  - `addons/strip-thinking.js` — افزونه‌ی حذف تینکینگ (در اجرا داخل `/data/9router/` کپی می‌شود)
- `entrypoint.sh` — تنظیم `DATA_DIR=/data`، کپی افزونه، خاموش‌کردن تونل در دیتابیس، اجرای `cli.js`
- `verify-package.js` — بررسی سالم‌بودن بسته قبل از دیپلوی (پیشنهاد: همیشه اجرا کن)
- `patch-manifest.json` — فهرست ۳۷ فایل پچ‌شده با اندازه

## دیپلوی روی Railway

1. این پوشه را در یک ریپو (خصوصی) بگذار یا با `railway up` از همین پوشه دیپلوی کن.
2. در Railway یک **Volume** به مسیر `/data` اضافه کن (اندازه 1GB کافی است).
3. متغیرها لازم نیست؛ فقط اگر خواستی پورت را عوض کنی `PORT` را بده. `HOSTNAME=0.0.0.0` از قبل هست.
4. بعد از بالا آمدن: دامنه‌ی Railway را برای سرویس بساز (Settings → Networking → Generate Domain).
5. داشبورد: `https://<دامنه>/dashboard` — در اولین اجرا رمز/کلید API را همان‌جا تنظیم کن.
6. کلید API بساز و در lorabarry آدرس را از `https://9router.mamadzero.kdns.fr` به `https://<دامنه‌ی Railway>` عوض کن.

## جابه‌جایی داده‌ها (اختیاری)

روی ویندوز این فایل‌ها را از `%APPDATA%\9router` بردار و در Volume (`/data`) بریز:
- `db/data.sqlite` (کلیدها، provider ها، تنظیمات)
- `thinking-history.json` (تاریخچه‌ی تینکینگ)

PolyGate جدا است و روی همین ایمیج نیست؛ اگر خواستی آن را هم ببری، ایمیج رسمی خودش (`B3hnamR/Polygate`) را جدا دیپلوی کن و آدرس آن را در ۹router از `127.0.0.1:4317` به آدرس سرویس PolyGate عوض کن.

## نکته‌های مهم

- تونل Cloudflare داخل کانتینر اجرا نمی‌شود و لازم هم نیست؛ دامنه‌ی Railway جایگزین آن است.
- نسخه‌ی ۹router پین است (`--skip-update` + `9router@0.6.3`)؛ اگر خواستی آپدیت کنی، اول پچ‌ها را برای نسخه‌ی جدید دوباره بساز و `patched/` را عوض کن.
- داشبورد تینکینگ روی اینترنت عمومی در دسترس می‌شود؛ حتماً برای ۹router رمز/کلید بگذار (در داشبورد: Settings).
- `railway.json` برای دیپلوی با CLI است؛ اگر با ریپو دیپلوی می‌کنی همان فایل را Railway خودکار می‌خواند.

## اجرای محلی برای تست (بدون Railway)

```bash
docker build -t 9router-patched .
docker run --rm -p 20128:20128 -v "$PWD/.roaming:/data" 9router-patched
# داشبورد: http://127.0.0.1:20128/dashboard
```
