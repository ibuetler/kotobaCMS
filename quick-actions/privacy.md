---
title: Privacy policy (Datenschutz)
order: 10
description: Writes a privacy policy for what your site really does (hosting, server logs, embedded content) and links it in the footer.
---

Create or update a privacy policy page (`privacy.html`; on a German site the page is titled "Datenschutzerklärung") for this site, following the Swiss Data Protection Act (FADP/revDSG) and, as visitors may come from the EU, the GDPR.

1. Call get_site_info, then read every page and `assets/` to find out what the site really does with visitors' data. Look for: contact details and email links; forms and where they send their data; embedded or loaded third-party content (videos, maps, fonts, scripts, iframes, social media widgets, analytics or tracking); cookies or local storage set by scripts.
2. The controller: the person or organisation that runs the site, with postal address and an email address for privacy questions. Use only what the site already shows (often on its legal notice or contact page). If the name, postal address or email is missing, do not invent them and do not write the page: list what is missing, ask the member for it, and stop.
3. Write plain, short sections, only for what applies:
   - Who is responsible (the controller).
   - Hosting: the site is hosted on kotobaCMS (`https://<platform>` from get_site_info). When pages are visited, the server records technical data (IP address, date and time, requested page, browser) to deliver the site and keep it secure; these logs are deleted after a short time. kotobaCMS also counts visits for the site's owner without cookies: it derives the country from the IP address and keeps only daily totals (pages, referring sites, countries, browser and system families, device types), never the IP address. The site sets no cookies unless step 1 found some.
   - Contact by email: what is processed when someone writes, and that it is used only to answer.
   - One section per third-party service found in step 1: what it is, which provider, what data goes to it and, for providers outside Switzerland and the EU, that data goes abroad. If you found none, say that the site embeds no third-party content and uses no tracking.
   - Visitors' rights: information, correction, deletion, objection, and complaint to the supervisory authority (in Switzerland the FDPIC, in the EU their national authority), by writing to the controller's email address.
   - The date of the last change (today's date from get_site_info).
     Do not claim anything you did not find in the site, and do not add generic sections that do not apply.
4. Build the page like the site's other pages (same header, navigation, footer and styles), with a clear `<h1>` and `<h2>` sections.
5. Link the page in the footer of every page with the text "Privacy" (German "Datenschutz", translated on pages in other languages), next to the footer's other links and in the same style. Do not add it to the main navigation. If such a link is already there, update it.

In your answer, list the services and data processing you found, say that the policy must be updated when the site starts using a new service, and that this is not legal advice.
