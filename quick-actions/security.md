---
title: Security contact (security.txt)
order: 8
description: Creates /.well-known/security.txt, the standard file that tells security researchers how to report a vulnerability in your site to you, and links it in the footer.
---

Create or update `.well-known/security.txt` (RFC 9116): plain UTF-8 text, one `Field: value` per line, starting with a short `#` comment that says what the file is for.

1. Call get_site_info for the hostnames, languages and today's date.
2. `Contact:` how to report a security problem. Use a contact the site already shows publicly: an email address as `mailto:…`, or the full `https://<hostname>/…` address of its contact page. If the site shows no contact, do not invent one and do not write the file: tell the member that a security contact is needed, ask for an email address or contact page to use, and stop.
3. `Expires:` 360 days after today, as `YYYY-MM-DDT00:00:00Z` (required by the standard, and at most a year ahead).
4. `Preferred-Languages:` the site's content language and its further languages, comma-separated (e.g. `en, de`).
5. `Canonical:` `https://<primary hostname>/.well-known/security.txt`, only if the site has a hostname.
6. Link the file in the footer of every page: a link with the text "Security" (translated on pages in other languages) to `/.well-known/security.txt`, written as a relative path from that page (`.well-known/security.txt` in the root, `../.well-known/security.txt` one folder down). Put it with the footer's other links and match their markup and style; if a link to the file is already there, leave it.

Do not add other fields and change nothing else. In your answer, give the address where the file can be found and say that the Expires date must be renewed before it passes, by running this action again.
