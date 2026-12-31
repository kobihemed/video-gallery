# Video Studio Portal — Google Drive & Deployment Guide

מדריך קצר צעד-אחר-צעד לחיבור **Google Drive** ל-Cloudflare Worker שלך ופריסת השדרוג ל-GitHub Pages.

---

## שלב 1: יצירת Google Cloud OAuth2 Refresh Token (פעם אחת בלבד)

כדי שה-Cloudflare Worker יוכל **גם להזרים MP4 פרטיים מה-Drive שלך, גם לסנכרן תיקיות, וגם להעלות קבצים ישירות מהפאנל**:

1. היכנס ל-[Google Cloud Console](https://console.cloud.google.com/) וצור פרויקט חדש (למשל `video-gallery-drive`).
2. בתפריט הצד: **APIs & Services → Library** → חפש **Google Drive API** ולחץ **Enable**.
3. עבור ל-**Google Auth Platform / OAuth consent screen**:
   - בחר **External** (או Internal אם זה Google Workspace).
   - מלא שם אפליקציה ואימייל.
   - תחת **Audience / Test users**, הוסף את כתובת ה-Gmail שלך (או לחץ **Publish App** כדי שה-Refresh Token **לא יפוג אחרי 7 ימים**! חשוב מאוד!).
   > **טיפ חשוב:** אפליקציה במצב *Testing* מפוגגת Refresh Token כל 7 ימים. מעבר למצב *Production / Published* שומר על הטוקן תקף לצמיתות (לא צריך אימות גוגל כל עוד רק אתה מאשר את האפליקציה לעצמך).
4. עבור ל-**Clients / Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - תחת **Authorized redirect URIs** הוסף:
     `https://developers.google.com/oauthplayground`
   - שמור את ה-**Client ID** וה-**Client Secret**.
5. פתח את [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/):
   - לחץ על גלגל השיניים (⚙️) בפינה הימנית העליונה → סמן **Use your own OAuth credentials** → הדבק את ה-**Client ID** וה-**Client Secret**.
   - בצד שמאל, תחת **Drive API v3**, בחר את ה-Scope:
     `https://www.googleapis.com/auth/drive`
   - לחץ **Authorize APIs**, התחבר עם חשבון ה-Google שלך ואשר (אם מופיעה אזהרת Unverified App, לחץ *Advanced → Go to ...*).
   - בשלב 2 לחץ **Exchange authorization code for tokens**.
   - העתק את ה-**Refresh token** (זה הערך שנשמור כסוד ב-Cloudflare).

---

## שלב 2: יצירת תיקיית שורש (Root Folder) ב-Google Drive

1. צור תיקייה חדשה ב-Google Drive שלך, למשל `Video Portal`.
2. (אופציונלי) צור בתוכה תת-תיקיות לפי פרויקטים (למשל `Ski`, `Clients`, `AI Demos`) והכנס לתוכן קבצי MP4 ערוכים.
3. פתח את התיקייה `Video Portal` והעתק את ה-ID מה-URL:
   `https://drive.google.com/drive/folders/<THIS_IS_YOUR_ROOT_FOLDER_ID>`

---

## שלב 3: הגדרת הסודות ופריסת ה-Cloudflare Worker

בתיקיית `worker/`, הגדר את הסודות החדשים (הסודות הישנים `ADMIN_PASSWORD_HASH`, `PASSWORD_SALT`, `JWT_SECRET` נשארים ללא שינוי!):

```bash
cd worker
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put GOOGLE_DRIVE_ROOT_FOLDER_ID
```

לאחר מכן פרוס את ה-Worker המעודכן:

```bash
npx wrangler deploy
```

---

## שלב 4: עדכון הקבצים ב-GitHub (`kobihemed/video-gallery`)

העלה / דחוף (push) ל-branch `main` בריפוזיטורי `kobihemed/video-gallery` את הקבצים המעודכנים:
- `index.html`
- `style.css`
- `app.js`
- `worker/index.js`
- `worker/wrangler.toml`
- `GOOGLE_DRIVE_SETUP.md`
- `README.md`

תוך כדקה האתר ב-`https://kobihemed.github.io/video-gallery/` יתעדכן אוטומטית!

---

## שימוש יומיומי (כמו Streamable!)

- **כניסה לפאנל הניהול:** הקלד `kobiadmin` בכל מקום באתר, או פתח `https://kobihemed.github.io/video-gallery/#admin` (או `Shift + Double-Click` על הלוגו).
- **העלאת MP4 ישירה ל-Drive:** בטאב **Upload & Drive**, בחר פרויקט וגרור קובץ MP4 — האתר מחלץ אוטומטית תמונה ממוזערת ומשך זמן, מעלה בחלקים (Chunked Resumable) ישירות ל-Google Drive, ומציג מיד כפתורי **Copy Share Link** (`?v=<code>`) ו-**Copy Embed** (`?embed=<code>`).
- **סנכרון אוטומטי מ-Drive:** הוספת קבצים ישירות ב-Google Drive? לחץ **Sync from Drive** בטאב **Upload & Drive** וכל התיקיות והקבצים יופיעו אוטומטית בפורטל.
- **שיתוף והטמעה:**
  - קישור צפייה נקי: `https://kobihemed.github.io/video-gallery/?v=<CODE>`
  - קישור הטמעה ל-iframe: `https://kobihemed.github.io/video-gallery/?embed=<CODE>`
