# Doughty HQ on Alexa: setup

## A. Firebase: give Alexa its own login
1. Go to **Authentication → Users → Add user**.
   - Email: `alexa@doughty-hq.app`
   - Password: make up a long one (20+ random characters) and keep it somewhere safe. You'll need it in step B5.
2. Go to **Firestore Database → Rules**. Replace everything with the new `firestore.rules` from this repo and **Publish**.
   This lets Alexa read everything and add to the shopping list, and nothing else.

## B. Cloudflare: the Worker that answers Alexa
1. In dash.cloudflare.com, go to **Workers & Pages → Create → Create Worker** (the "Hello World" one).
2. Name it `doughty-hq-alexa` and click **Deploy**.
3. Click **Edit code**, delete everything, paste in all of `alexa/worker.js`, and click **Deploy**.
4. Copy the Worker's address, for example `https://doughty-hq-alexa.YOURNAME.workers.dev`.
5. Go back to the Worker and open **Settings → Variables and Secrets → Add**:
   - `FIREBASE_API_KEY`, type **Text**: `AIzaSyAOMSaDVspsWIt_5T10JUkiSHcr-yD3u1U`
   - `ALEXA_PASSWORD`, type **Secret**: the password from step A1
   - `SKILL_ID`, type **Text**: your skill ID, from the Alexa console's skill list ("Copy Skill ID"). It starts `amzn1.ask.skill.`
   - Click **Deploy** / Save.

## C. Alexa console: the skill
1. Open the skill and go to **Build → Interaction Model → JSON Editor**. Delete everything, paste in all of `alexa/interaction-model.json`, and click **Save**.
2. Go to **Build → Endpoint**:
   - Choose **HTTPS**.
   - Default Region: paste the Worker address from B4.
   - In the dropdown, choose **"My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority"**.
   - Click **Save**.
3. Click **Build skill** at the top and wait for "Build successful".
4. Open the **Test** tab and set "Skill testing is enabled in" to **Development**.
5. Type or say: `ask twenty four what's on today`

## Things to say to your Echo
- "Alexa, ask Twenty Four skill what's on today"
- "Alexa, ask Twenty Four skill what's on tomorrow" / "...what's coming up this week"
- "Alexa, ask Twenty Four skill what's for tea"
- "Alexa, ask Twenty Four skill what's on the shopping list"
- "Alexa, tell Twenty Four skill to add milk and bread"
- "Alexa, ask Twenty Four skill what jobs need doing" / "...read the notices"
- "Alexa, open Twenty Four skill" starts a chat where you can ask several things, then say "stop"

The skill stays in Development, so it works on any Echo signed into your Amazon account and nobody else can find it.
If Alexa struggles with "H.Q.", change the invocation name under **Build → Invocation** to `doughty house`, then click Save and Build again.
