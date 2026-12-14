/** English UI strings. Every user-facing platform string goes here (REQUIREMENT.md NFR-3). */
export const en = {
  'product.name': 'kotobaCMS',
  'product.tagline': 'Build your website by talking to it.',
  'landing.intro':
    'Describe what you want and watch your site change as you type. kotobaCMS writes the code, you keep the control: drafts, history, undo and one-click publishing.',
  'landing.how.title': 'How it works',
  'landing.how.step1': 'Create an account and pick a starting profile and color scheme.',
  'landing.how.step2': 'Tell the AI what to change. Your draft updates live next to the chat.',
  'landing.how.step3': 'Publish to your own subdomain or bring your own domain.',
  'landing.pricing.title': 'Pricing',
  'landing.pricing.body':
    'Every site gets a free monthly AI allowance. Need more? Buy extra tokens. Your own domain is available as a paid add-on.',
  'landing.showcase.title': 'Made with kotobaCMS',
  'landing.showcase.empty': 'The first sites are being crafted right now.',
  'landing.cta.register': 'Create your site',
  'landing.cta.login': 'Log in',
  'footer.imprint': 'Imprint',
  'footer.privacy': 'Privacy',
  'footer.terms': 'Terms',
  'setup.title': 'Set up the superadmin account',
  'setup.intro':
    'Choose a password for {username}. Two-factor authentication can be added afterwards.',
  'setup.password': 'Password',
  'setup.passwordConfirm': 'Repeat password',
  'setup.submit': 'Save password',
  'setup.invalid':
    'This setup link is invalid or has expired. Restart the app container to get a new one.',
  'setup.done': 'Password saved. You can log in once login is available (milestone M1).',
  'error.passwordTooShort': 'The password must be at least {min} characters long.',
  'error.passwordMismatch': 'The passwords do not match.',
  'error.badOrigin': 'The request was rejected because it did not come from this site.',
  'error.notFound': 'Not found',
  'site.notFound.title': 'Site not found',
  'site.notFound.body': 'There is no published site at this address.',
  'preview.unavailable': 'Draft previews are not available yet.',
} as const;

export type MessageKey = keyof typeof en;
