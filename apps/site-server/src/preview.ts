import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { mediaVariantsRoot, siteRepoDir, verifyPreviewToken } from '@kotoba/core';
import { contentTypeFor, readFileLimited, resolveFile, safeSegments } from './files.js';

const MAX_INJECT_BYTES = 5 * 1024 * 1024;

/**
 * Talks to the editor: reports the current page and scroll position, and scrolls
 * when the editor asks (keeps the position across live refreshes, ED-3). Messages
 * go only to the app origin, and only the app origin is obeyed.
 */
export function navScript(appOrigin: string, prefix: string): string {
  const js = (v: string) => JSON.stringify(v).replace(/</g, '\\u003c');
  const o = js(appOrigin);
  const p = js(prefix);
  return `<script>(function(){try{if(window.parent===window)return;var o=${o},p=${p},l=location.pathname,t=0;var path=l.indexOf(p)===0?l.slice(p.length)||'/':'/';function send(m){window.parent.postMessage(m,o);}send({type:'kotoba:preview-location',path:path,title:document.title});addEventListener('scroll',function(){if(t)return;t=setTimeout(function(){t=0;send({type:'kotoba:preview-scroll',y:Math.round(scrollY)});},150);},{passive:true});addEventListener('message',function(e){if(e.origin!==o||e.source!==window.parent)return;var d=e.data;if(d&&d.type==='kotoba:scroll-to'&&typeof d.y==='number')scrollTo(0,d.y);});}catch(e){}})();</script>`;
}

/** Puts `snippet` right before `</body>` (or at the end when there is none). */
export function injectBeforeBodyEnd(html: string, snippet: string): string {
  const idx = html.toLowerCase().lastIndexOf('</body>');
  return idx === -1 ? html + snippet : html.slice(0, idx) + snippet + html.slice(idx);
}

export interface PreviewOptions {
  dataDir: string;
  secret: string;
  appOrigin: string;
  previewHost: string;
  now?: () => Date;
}

/**
 * Draft previews: `preview.BASE_DOMAIN/s/<signed-token>/<path>` (REQUIREMENT.md §3.4).
 * Everything here runs in an opaque sandboxed origin (CSP set by the server hook).
 */
export function registerPreview(app: FastifyInstance, opts: PreviewOptions): void {
  const escaped = opts.previewHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hostConstraint = { host: new RegExp(`^${escaped}(:\\d+)?$`, 'i') };

  const serve = async (rawUrl: string, reply: FastifyReply, head: boolean) => {
    const pathOnly = rawUrl.split('?')[0]!;
    const match = /^\/s\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\/.*)?$/.exec(pathOnly);
    if (!match) return null;
    const token = match[1]!;
    const rest = match[2];
    const claims = verifyPreviewToken(token, opts.secret, opts.now?.() ?? new Date());
    if (!claims) return null;
    const prefix = `/s/${token}`;
    // `/s/<token>` → `/s/<token>/` so relative URLs resolve under the prefix.
    if (rest === undefined) return reply.redirect(`${prefix}/`, 302);

    const segments = safeSegments(rest);
    if (!segments) return null;
    let root: string;
    try {
      root = siteRepoDir(opts.dataDir, claims.siteId);
    } catch {
      return null;
    }
    // `media/<id>/<file>`: approved image variants, stored outside the git tree
    // (only approved images exist there, MED-3).
    if (segments[0] === 'media') {
      if (segments.length !== 3) return null;
      const media = await resolveFile(
        mediaVariantsRoot(opts.dataDir, claims.siteId),
        segments.slice(1),
      );
      if (!media) return null;
      reply.code(200).type(contentTypeFor(media.file)).header('Content-Length', media.size);
      return head ? reply.send() : reply.send(createReadStream(media.file));
    }
    let found = await resolveFile(root, segments);
    let status = 200;
    if (!found) {
      found = await resolveFile(root, ['404.html']);
      if (!found) return null;
      status = 404;
    }
    // Directory without trailing slash: redirect so relative links work.
    if (
      status === 200 &&
      segments.length &&
      !rest.endsWith('/') &&
      found.file.endsWith('/index.html') &&
      !segments.at(-1)!.endsWith('index.html')
    ) {
      return reply.redirect(`${prefix}${rest}/`, 302);
    }

    const type = contentTypeFor(found.file);
    reply.code(status).type(type);
    if (head) return reply.header('Content-Length', found.size).send();
    if (type.startsWith('text/html')) {
      const buf = await readFileLimited(found.file, MAX_INJECT_BYTES);
      if (buf)
        return reply.send(
          injectBeforeBodyEnd(buf.toString('utf8'), navScript(opts.appOrigin, prefix)),
        );
    }
    return reply.header('Content-Length', found.size).send(createReadStream(found.file));
  };

  app.get('/s/*', { constraints: hostConstraint }, async (req, reply) => {
    const result = await serve(req.raw.url ?? '', reply, req.method === 'HEAD');
    if (result === null) return reply.callNotFound();
    return result;
  });
}
