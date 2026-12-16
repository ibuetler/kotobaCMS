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
};
