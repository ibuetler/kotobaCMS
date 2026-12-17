import type { MailMessage } from '../mailer.js';

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function build(
  to: string,
  subject: string,
  lines: string[],
  link?: { url: string; label: string },
) {
  const text = [
    ...lines,
    ...(link ? ['', `${link.label}: ${link.url}`] : []),
    '',
    '— kotobaCMS',
  ].join('\n');
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1d1b18">${lines
    .map((l) => `<p>${esc(l)}</p>`)
    .join('')}${
    link
      ? `<p><a href="${esc(link.url)}" style="display:inline-block;padding:.6rem 1rem;background:#c2410c;color:#fff;border-radius:.4rem;text-decoration:none">${esc(link.label)}</a></p><p style="color:#6b6560;font-size:.9em">${esc(link.url)}</p>`
      : ''
  }<p style="color:#6b6560">— kotobaCMS</p></body></html>`;
  return { to, subject, text, html } satisfies MailMessage;
}

const n = (v: number) => v.toLocaleString('en-US');
const day = (d: Date) =>
  d.toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

export const emails = {
  quotaWarning: (
    to: string,
    username: string,
    v: { site: string; percent: number; used: number; allowance: number; url: string },
  ) =>
    build(
      to,
      `${v.site}: ${v.percent} % of this month's AI tokens used`,
      [
        `Hi ${username},`,
        `“${v.site}” has used ${n(v.used)} of its ${n(v.allowance)} AI tokens this month (${v.percent} %).`,
        'The allowance starts again on the 1st of next month. Larger requests use more tokens; small, precise prompts go further.',
      ],
      { url: v.url, label: 'Open the site' },
    ),

  quotaReached: (
    to: string,
    username: string,
    v: { site: string; credits: number; contact: string; url: string },
  ) =>
    build(
      to,
      `${v.site}: this month's AI tokens are used up`,
      [
        `Hi ${username},`,
        `“${v.site}” has used all AI tokens included this month.`,
        v.credits > 0
          ? `The AI keeps working with the site's prepaid tokens: ${n(v.credits)} left.`
          : 'AI editing is paused for this site until the allowance starts again on the 1st of next month.',
        v.contact,
      ],
      { url: v.url, label: 'Open the site' },
    ),

  globalCapReached: (to: string, username: string, v: { used: number; cap: number; url: string }) =>
    build(
      to,
      'kotobaCMS: the monthly AI token cap is reached',
      [
        `Hi ${username},`,
        `All sites together have used ${n(v.used)} AI tokens this month; the cap is ${n(v.cap)}.`,
        'AI editing and image moderation are paused for everyone except superadmins until the 1st of next month, or until you raise the cap.',
      ],
      { url: v.url, label: 'Open the settings' },
    ),

  verifyEmail: (to: string, username: string, url: string) =>
    build(
      to,
      'Confirm your email address',
      [
        `Hi ${username},`,
        'Please confirm your email address to start building sites with kotobaCMS. The link is valid for 48 hours.',
      ],
      { url, label: 'Confirm email address' },
    ),

  passwordReset: (to: string, username: string, url: string) =>
    build(
      to,
      'Reset your password',
      [
        `Hi ${username},`,
        'Someone asked to reset the password of your kotobaCMS account. The link is valid for 30 minutes and works once.',
        'If this was not you, ignore this email: your password stays unchanged.',
      ],
      { url, label: 'Choose a new password' },
    ),

  accountDeleted: (
    to: string,
    username: string,
    p: { purgeAt: Date; deletedSites: string[]; leftSites: string[]; byOperator: boolean },
  ) =>
    build(to, 'Your kotobaCMS account was deleted', [
      `Hi ${username},`,
      p.byOperator
        ? 'Your kotobaCMS account was deleted by the operator. You can no longer sign in.'
        : 'Your kotobaCMS account was deleted as you asked. You can no longer sign in.',
      ...(p.deletedSites.length
        ? [`These sites were deleted with it and are offline: ${p.deletedSites.join(', ')}.`]
        : []),
      ...(p.leftSites.length
        ? [
            `You are no longer a member of: ${p.leftSites.join(', ')}. Their other owners keep them.`,
          ]
        : []),
      `Your account and these sites are removed for good on ${day(p.purgeAt)}. Until then, reply to this email if you want them back.`,
    ]),

  accountPurgeSoon: (to: string, username: string, p: { purgeAt: Date }) =>
    build(to, 'Your deleted kotobaCMS account is removed soon', [
      `Hi ${username},`,
      `Your deleted kotobaCMS account and the sites deleted with it are removed for good on ${day(p.purgeAt)}. After that they cannot be restored.`,
      'If you want them back, reply to this email before then. Otherwise there is nothing to do.',
    ]),

  formSubmission: (
    to: string,
    username: string,
    p: {
      siteName: string;
      formId: string;
      fields: [string, string][];
      url: string;
      lastToday: boolean;
    },
  ) =>
    build(
      to,
      `New message from "${p.siteName}"`,
      [
        `Hi ${username},`,
        `Someone sent the form "${p.formId}" on your site "${p.siteName}":`,
        ...p.fields.map(
          ([name, value]) => `${name}: ${value.length > 1500 ? `${value.slice(0, 1500)}…` : value}`,
        ),
        'This message was written by a visitor of your site. Be careful with links and attachments it mentions.',
        ...(p.lastToday
          ? ['This is the last email about new messages today; further ones are only in the inbox.']
          : []),
      ],
      { url: p.url, label: 'Open the inbox' },
    ),

  siteUnderReview: (to: string, username: string, p: { siteName: string; url: string }) =>
    build(
      to,
      `"${p.siteName}" was reported by visitors`,
      [
        `Hi ${username},`,
        `Several visitors reported your site "${p.siteName}". It stays online, but your next publish waits until the kotobaCMS team has reviewed the site.`,
        'If something on the site breaks the terms of use, please change it. You do not need to do anything else.',
      ],
      { url: p.url, label: 'Open the editor' },
    ),

  siteInvitation: (
    to: string,
    p: {
      siteName: string;
      invitedBy: string;
      role: 'owner' | 'editor';
      url: string;
      expiresAt: Date;
    },
  ) =>
    build(
      to,
      `${p.invitedBy} invited you to "${p.siteName}"`,
      [
        'Hi,',
        `${p.invitedBy} invited you to work on the website "${p.siteName}" on kotobaCMS as ${p.role === 'owner' ? 'an owner' : 'an editor'}.`,
        p.role === 'owner'
          ? 'Owners edit and publish the site and manage its members.'
          : 'Editors change the site with the AI assistant and see its messages and statistics; owners publish it.',
        `Accept with the button below by ${day(p.expiresAt)}. If you have no kotobaCMS account yet, register with this email address first. If you did not expect this, ignore this email.`,
      ],
      { url: p.url, label: 'Accept the invitation' },
    ),

  siteExportReady: (
    to: string,
    username: string,
    p: { siteName: string; url: string; expiresAt: Date },
  ) =>
    build(
      to,
      `Your backup of "${p.siteName}" is ready`,
      [
        `Hi ${username},`,
        `The backup of your site "${p.siteName}" is ready. Download it in the site's Backup tab until ${day(p.expiresAt)}; after that it is removed and you can make a new one.`,
        'Keep the file safe: it contains your whole site, its history and its images. You can import it as a new site on any kotobaCMS.',
      ],
      { url: p.url, label: 'Open the site' },
    ),

  securityNotice: (to: string, username: string, event: string) =>
    build(to, `Security notice: ${event}`, [
      `Hi ${username},`,
      `This is a notice that the following change was made to your kotobaCMS account: ${event}.`,
      'If this was not you, reset your password immediately and contact support.',
    ]),

  newLogin: (to: string, username: string, details: { ip: string; userAgent: string; at: Date }) =>
    build(to, 'New login to your account', [
      `Hi ${username},`,
      `Your kotobaCMS account was just used to log in from a new browser or device.`,
      `Time: ${details.at.toISOString()} · IP address: ${details.ip} · Browser: ${details.userAgent}`,
      'If this was not you, reset your password and review your active sessions in the account settings.',
    ]),

  approvalRequested: (
    to: string,
    username: string,
    p: { siteName: string; hostname: string | null; requestedBy: string; reReview: boolean },
    url: string,
  ) =>
    build(
      to,
      `Approval needed: "${p.siteName}"`,
      [
        `Hi ${username},`,
        p.reReview
          ? `${p.requestedBy} published "${p.siteName}", which is under re-review. The publish waits for your approval.`
          : `${p.requestedBy} asked to publish "${p.siteName}" for the first time. It waits for your approval.`,
        ...(p.hostname ? [`Address: ${p.hostname}`] : []),
      ],
      { url, label: 'Review in the admin console' },
    ),

  featureRequested: (
    to: string,
    username: string,
    p: {
      title: string;
      body: string;
      requestedBy: string;
      siteName: string | null;
      images?: number;
    },
    url: string,
  ) =>
    build(
      to,
      `Feature request: ${p.title}`,
      [
        `Hi ${username},`,
        p.siteName
          ? `${p.requestedBy} sent a feature request while editing "${p.siteName}":`
          : `${p.requestedBy} sent a feature request:`,
        p.title,
        ...p.body.split(/\n{2,}/).slice(0, 10),
        ...(p.images
          ? [
              `${p.images === 1 ? 'One image is' : `${p.images} images are`} attached; open the request to see them.`,
            ]
          : []),
      ],
      { url, label: 'Open feature requests' },
    ),

  featureRequestUpdated: (
    to: string,
    username: string,
    p: { title: string; status: string; reply: string | null },
    url: string,
  ) =>
    build(
      to,
      `Your feature request: ${p.status}`,
      [
        `Hi ${username},`,
        `Your feature request "${p.title}" is now: ${p.status}.`,
        ...(p.reply ? ['Reply from the kotobaCMS team:', ...p.reply.split(/\n{2,}/)] : []),
      ],
      { url, label: 'See your requests' },
    ),

  publishApproved: (to: string, username: string, siteName: string, url: string) =>
    build(
      to,
      `"${siteName}" was approved`,
      [
        `Hi ${username},`,
        `Your site "${siteName}" was approved for publishing.`,
        'It goes live as soon as its address resolves and its certificate is issued; you will get another email then.',
      ],
      { url, label: 'Open the editor' },
    ),

  publishRejected: (to: string, username: string, siteName: string, reason: string, url: string) =>
    build(
      to,
      `"${siteName}" was not approved`,
      [
        `Hi ${username},`,
        `Your request to publish "${siteName}" was not approved.`,
        `Reason: ${reason}`,
        'You can change the site and publish again.',
      ],
      { url, label: 'Open the editor' },
    ),

  siteLive: (to: string, username: string, siteName: string, url: string) =>
    build(
      to,
      `"${siteName}" is live`,
      [`Hi ${username},`, `Your site "${siteName}" is now live.`],
      { url, label: 'Visit the site' },
    ),

  // ---- Custom domains (DOM-1..6) ------------------------------------------------

  customDomainRequested: (
    to: string,
    username: string,
    p: { siteName: string; requestedBy: string; message: string | null },
    url: string,
  ) =>
    build(
      to,
      `Custom domain requested for "${p.siteName}"`,
      [
        `Hi ${username},`,
        `${p.requestedBy} asks for the custom-domain add-on for "${p.siteName}".`,
        ...(p.message ? [`Their note: ${p.message}`] : []),
        'Enable it in the admin console once it is paid, or decline it with a reason.',
      ],
      { url, label: 'Open custom domains' },
    ),

  customDomainEnabled: (to: string, username: string, siteName: string, url: string) =>
    build(
      to,
      `Custom domain enabled for "${siteName}"`,
      [
        `Hi ${username},`,
        `"${siteName}" can now use your own domain.`,
        'Add the domain in the editor (Domain tab); it shows the DNS records to create at your DNS provider.',
      ],
      { url, label: 'Add your domain' },
    ),

  customDomainDeclined: (
    to: string,
    username: string,
    siteName: string,
    reason: string,
    url: string,
  ) =>
    build(
      to,
      `Custom domain for "${siteName}" not enabled`,
      [
        `Hi ${username},`,
        `Your request for a custom domain for "${siteName}" was not enabled.`,
        `Reason: ${reason}`,
      ],
      { url, label: 'Open the editor' },
    ),

  customDomainEnded: (
    to: string,
    username: string,
    p: { siteName: string; reason: string; fallback: string | null },
    url: string,
  ) =>
    build(
      to,
      `Custom domain for "${p.siteName}" ended`,
      [
        `Hi ${username},`,
        `The custom-domain add-on of "${p.siteName}" has ended.`,
        `Reason: ${p.reason}`,
        p.fallback
          ? `The site is served at ${p.fallback} again; you can remove the DNS records of your domain.`
          : 'You can remove the DNS records of your domain.',
      ],
      { url, label: 'Open the editor' },
    ),

  customDomainLive: (to: string, username: string, siteName: string, url: string) =>
    build(
      to,
      `"${siteName}" is live at your domain`,
      [
        `Hi ${username},`,
        `Your domain is verified and has its certificate: "${siteName}" is now served at ${url}.`,
        'Its kotobaCMS address keeps working and forwards visitors to your domain.',
      ],
      { url, label: 'Visit the site' },
    ),

  customDomainProblem: (
    to: string,
    username: string,
    p: {
      siteName: string;
      domain: string;
      kind: 'timeout' | 'dns_changed';
      fallback: string | null;
    },
    url: string,
  ) =>
    build(
      to,
      `${p.domain}: ${p.kind === 'timeout' ? 'not verified' : 'no longer points to kotobaCMS'}`,
      [
        `Hi ${username},`,
        p.kind === 'timeout'
          ? `We could not verify ${p.domain} for "${p.siteName}" within 7 days, so we stopped checking. Check the DNS records in the editor and start the check again.`
          : `${p.domain} no longer points to kotobaCMS, so "${p.siteName}" is not served there any more.`,
        ...(p.kind === 'dns_changed' && p.fallback
          ? [`Visitors reach the site at ${p.fallback} meanwhile.`]
          : []),
        'Once the DNS records are right again, start the check in the Domain tab of the editor.',
      ],
      { url, label: 'Open the Domain tab' },
    ),
};
