// marketing_consent_days: 180 used by the polciy loader.
export function applyMarketingConsentDays({ contact, consentIsCurrent }: { contact: { hasOptedIn: boolean; hasEmail: boolean }; consentIsCurrent: boolean }) {
  return contact.hasOptedIn && consentIsCurrent;
}
