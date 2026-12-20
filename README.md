# Doughty HQ: setup guide

This takes about 20 minutes, once. You'll need a Google account for Firebase and your GitHub account.

## 1. Make the Firebase project
1. Go to console.firebase.google.com, click **Create a project**, and call it `doughty-hq`. You can turn Google Analytics off.
2. **Build → Authentication → Get started → Email/Password → Enable → Save.**
   (Nobody types an email. The app makes one behind the scenes from each name.)
3. **Build → Firestore Database → Create database.** Pick location `europe-west2 (London)` and **production mode**.
4. In Firestore, open the **Rules** tab, delete what's there, paste in everything from `firestore.rules`, and click **Publish**.
   This means only the four of you can read or write anything.
5. Click the **cog → Project settings**, scroll to **Your apps**, and click the **web icon `</>`**. Register it as `Doughty HQ` and skip hosting.
   Firebase then shows a `firebaseConfig` with `apiKey`, `authDomain` and the rest.

## 2. Put your config in the app
Open `index.html` and find `FIREBASE_CONFIG` near the top of the script. Copy each value in from Firebase:
```js
const FIREBASE_CONFIG = {
  apiKey: "AIza...",
  authDomain: "doughty-hq.firebaseapp.com",
  projectId: "doughty-hq",
  storageBucket: "doughty-hq.firebasestorage.app",
  messagingSenderId: "123...",
  appId: "1:123...:web:abc..."
};
```
It's safe for these values to be public. The Firestore rules are what keep your data private.

## 3. Put it on GitHub Pages
1. Create a new **public** repo called `doughty-hq`.
2. **Add file → Upload files**, then drag in every file from this folder and commit.
3. Go to **Settings → Pages → Deploy from a branch**, choose `main` and `/ (root)`, and save.
4. After about a minute, the app is live at `https://YOUR-USERNAME.github.io/doughty-hq/`

## 4. Let Firebase trust the GitHub address
In Firebase, go to **Authentication → Settings → Authorised domains → Add domain** and enter `YOUR-USERNAME.github.io`.

## 5. Everyone sets up their phone
1. Open the link: **Safari** on iPhone, **Chrome** on Android.
2. Tap your name, then **First time? Set my PIN**, and choose a 4-digit PIN.
3. Add it to the home screen:
   - **iPhone:** Share → Add to Home Screen
   - **Android:** ⋮ → Add to Home screen / Install app
4. Open it from the home screen icon, tap your avatar (top right), then **Turn on alerts**.

## 6. Lock it down (once all four have PINs)
Go to **Authentication → Settings → User actions** and untick **Enable create (sign-up)**.
After that, nobody can make new accounts. If someone forgets their PIN, delete their user in **Authentication → Users** and they can set a new one. You'll need to re-tick sign-up for a minute first.

## What it costs
Nothing. The free Firebase plan (Spark) covers far more than four people will use. Photos aren't included, so no Storage or billing is needed.

## Good to know
- **Alerts:** you get alerts and pop-ups when something new arrives while the app is open or recently used. Proper push alerts with the app fully closed would need a Firebase Cloud Function, which requires the pay-as-you-go plan. That can be added later.
- **Updates:** upload a new `index.html` to the repo. Phones pick it up the next time the app opens. If not, close the app fully and reopen it.
- **Demo mode:** if `apiKey` is left empty, the app runs on its own and saves only on that phone. That's handy for trying it out.
