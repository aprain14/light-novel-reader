# Light Novel Reader

A private, offline EPUB reader for webnovels that installs on an iPhone from Safari. No Mac or App Store needed.

- Add EPUBs from the Files app, including books with thousands of chapters
- Searchable chapter list, and your exact place saved in every book
- Add a newer EPUB of an ongoing novel and keep your place
- Light, sepia, dark and black themes, plus text size, font, spacing and margins
- Works offline, and can save your reading progress to a file

- Keeps your books and progress in your own private Cloudflare storage, so they follow you to any device
- Separate library and password for each person you let in

The five books you opened most recently also stay on the phone for offline reading. Others download when you open them.

## Put it online with Cloudflare

Do these in order, in the [Cloudflare dashboard](https://dash.cloudflare.com).

1. **Turn on file storage.** Go to **Storage & databases > R2 > Overview** and complete the sign-up. It includes 10 GB free. Cloudflare may ask for a card and bills for anything above the free amount.
2. **Connect this repository.** Go to **Workers & Pages > Create application > GitHub** and pick it. Name it `light-novel-reader`, which has to match `wrangler.jsonc`. Leave the build command empty, keep `npx wrangler deploy` as the deploy command, and select **Save and Deploy**. The first deploy creates the storage and database for you.
3. **Set your password.** Open the new Worker, then **Settings > Variables and Secrets > Add**. Choose the type **Secret**, name it `READER_PASSWORD`, and enter a long password of at least 10 characters. Select **Deploy**.
4. **Choose your address.** In the same Worker, go to **Settings > Domains & Routes > Add > Custom Domain** and enter an address such as `reader.yourdomain.com`.

After that, every change to the `main` branch goes live by itself, and the app offers the update next time you open it.

Never put a password in this repository. It belongs only in the Cloudflare dashboard.

## Let a friend in

1. In the Worker, go to **Settings > Variables and Secrets > Add**.
2. Add a **Secret** named `READER_PASSWORD_` plus their name in capitals, such as `READER_PASSWORD_ALEX`. Give them a different password from yours, with at least 10 characters.
3. Select **Deploy**, then send them the address and their password.

They get their own library and progress. Neither of you can see the other's in the app, but as the owner of the Cloudflare account you could open their stored files. Their books count towards your storage.

**To remove them,** delete their secret and deploy. They're signed out straight away, though books already on their phone stay there. To free up the space, open your bucket in R2 and delete the folder `users/alex/`.

**To move them to their own copy,** have them do this before you remove them:

1. In your app, open the **...** menu at the top and choose **Save progress file**.
2. For any book they no longer have, open its **...** menu and choose **Save a copy of the EPUB**.
3. In their own app, choose **Restore from a progress file**, then add the EPUBs. Each book picks up where they left off.

## Install it on an iPhone

Open the address in Safari, tap **Share**, then **Add to Home Screen**. If there's an **Open as Web App** switch, leave it on. Sign in and add books from the installed app, because it doesn't share a sign-in with the Safari tab. On Android, use Chrome's **Add to Home screen**.

## Work on the code

You need [Node.js](https://nodejs.org) 22 or newer.

```sh
npm install
npm run dev                       # runs the app on your computer, with pretend storage
npx playwright install chromium   # once, before the first test run
npm test
```

To sign in while running it locally, make a file called `.dev.vars` containing `READER_PASSWORD=some-test-password`. Git ignores that file.

| Where | What it does |
| --- | --- |
| `public/index.html`, `public/style.css` | The screens and how they look |
| `public/js/library.js` | Adding, updating and removing books, and progress files |
| `public/js/reader.js` | Reading, chapter list, saved place and text settings |
| `public/js/epub.js` | Opens EPUB files and finds their chapters |
| `public/js/chapter.js` | Turns a chapter into safe page content |
| `public/js/store.js` | Saves everything on the device |
| `public/js/sync.js` | Keeps the device and the cloud library in step |
| `worker/index.js` | The private storage: books, progress and who may see them |
| `worker/auth.js` | Passwords and sign-in |
| `public/sw.js` | Makes the app work offline |
| `scripts/build.mjs` | Prepares `dist/`, the folder that goes online |

EPUBs are unpacked with [fflate](https://github.com/101arrowz/fflate) (MIT licence, included in its file).
