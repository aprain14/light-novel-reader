# Light Novel Reader

My personal EPUB reader for webnovels. It's a web app that installs on an iPhone from Safari, with no Mac or App Store needed.

**This is a private project.** The code is public, but my library isn't. The cloud library needs a password that only I give out, and there are no public sign-ups. No books, passwords or reading data are kept in this repository.

## Features

- Opens EPUB files, including novels with thousands of chapters
- Loads the library and saved books from the device, without waiting for the network
- Searchable chapter list, with my exact place saved in every book
- Bookmarks between paragraphs, with a list to jump back to them, and fast scrolling that stops when it reaches one
- Continuous scroll into the next chapter, which can be turned off
- Updates an ongoing novel from a newer EPUB without losing my place
- Sorts and filters the library, and puts books on hold
- Reading stats for each book
- Light, sepia, dark and black themes
- Adjustable text size, font, spacing and margins
- Keeps the screen on while I read
- Syncs books, progress, bookmarks and stats between devices
- Keeps the five most recently opened books on the device for offline reading
- Saves reading progress to a file as a backup
- Shows what's new after each update

## How it works

The app is plain HTML, CSS and JavaScript. It runs on a Cloudflare Worker, with books stored in R2 and reading progress, bookmarks and stats in D1. The password is stored as an encrypted secret in Cloudflare, never in the code.

## Credits

EPUBs are unpacked with [fflate](https://github.com/101arrowz/fflate) (MIT licence, included in its file).
