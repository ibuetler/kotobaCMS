---
title: Favicon & social preview
order: 6
description: Creates the small icon shown in the browser tab and a preview image that appears when someone shares a link to your site.
---

Create a simple, recognizable favicon as `favicon.svg` (square viewBox, works at 16 px, uses the site's primary color from `assets/theme.css` as a literal hex value since SVG favicons cannot read CSS variables) and a social preview image as `assets/social-card.svg` (1200×630, site name and a short tagline, readable contrast). Link the favicon on every page with `<link rel="icon" href="favicon.svg" type="image/svg+xml">` (adjust the relative path for nested pages) and add `og:image` pointing to the social card. Note that some networks need a PNG social image, which becomes possible once media uploads exist.
