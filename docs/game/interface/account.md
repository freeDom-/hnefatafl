# Account and profile surfaces

[Interface index](README.md) · [Profile privacy](#my-profile) · [Security](../../administration/security.md) · [User management](../../administration/user-management.md)

## Login

**Purpose:** authenticate. **Access:** `/login`, or redirect after logout/session
expiry.

![Login form](../../assets/game/game-login.jpg)

**Main functionality:** username/email and password; links to registration, password
recovery, verification resend and the public Watch Hall.

**Controls and restrictions:** registration links appear only when enabled; errors
stay inline; no default credentials exist.

## Registration and verification

**Purpose:** create and verify an account. **Access:** `/register` and
`/verify-email`.

![Registration form](../../assets/game/game-register.jpg)

![Verification confirmation](../../assets/game/game-verify-confirm.jpg)

**Main functionality:** username/email/password with policy validation; single-use
verification link; explicit **Verify email** confirmation. An expired/used link
offers resend.

![Verification resend](../../assets/game/game-verify-email.jpg)

**Controls and restrictions:** registration and mail delivery are operator-enabled;
responses do not reveal account existence.

## Password recovery

**Purpose:** request and complete a password reset. **Access:** `/forgot-password`
and `/reset-password`.

![Password recovery request](../../assets/game/game-forgot-password.jpg)

![Set a new password](../../assets/game/game-reset-password.jpg)

**Main functionality:** request an email link, then enter and confirm a new password.

**Controls and restrictions:** single-use expiring link; the full reset form appears
only with a valid token; invalid/expired links offer a new request.

## My Profile

**Purpose:** manage public profile fields, security and appearance. **Access:**
`/profile` or **My Profile** in the account menu.

![Profile personal information, account security and appearance](../../assets/game/game-profile.jpg)

**Main functionality:** selected portrait, display name, country, city, optional
date of birth, email verification and password change, and appearance settings.

**Profile fields:**

| Field | Handling |
| --- | --- |
| Display name | Editable; at most 80 Unicode code points |
| Country | Editable; ISO country catalog; shown in the detailed leaderboard |
| City | Editable; at most 100 Unicode code points; shown in the detailed leaderboard |
| Date of birth | Editable and optional; the detailed leaderboard shows derived integer age; the full date stays private |
| Username, email, verification | Read-only owner information; the username is the public identity and email stays private |
| Selected portrait | Read-only here; equip portraits in the Hall of Renown |
| Legacy birth year | Read-only private hint retained until a full date is entered or cleared |
| Legacy publication exceptions | Saved display name, country or city can remain unpublished after migration |

Display names and cities are NFC-normalized, reject control/bidirectional
characters and enforce their code-point limits. Birth dates are complete ISO dates
from 1900-01-01 through the current UTC date.

**Profile publication:** all editable fields are optional. A populated editable
field becomes public, with the date-of-birth exception described in the table,
unless a legacy publication exception applies. Clearing a field withdraws its public
value. Legacy exceptions keep a previously private display name, country or city
private until that field is edited or explicitly reconfirmed with **Publish saved …
on save**. There are no permanent publication checkboxes. A display name is shown
with **(@username)** when it differs from the username; equal values omit the
duplicate attribution.

**Account security:** unverified accounts can resend verification; password changes
require the current password and a new password of 12–256 characters with at least
four distinct characters. A successful password change keeps the submitting session
and signs out other sessions. Verification/reset links are single-use, expiring and
only the newest works. The profile never displays raw tokens.

**Appearance and identity:** choose a UI theme (King's Table, Iron Ash, Saga Hall,
Classic Table), board (Golden oak, Old walnut, Fjord slate), tokens (Classic stones,
Viking figures, Carved wood) and interface scale (Compact, Default, Large or
follow-display). Preferences are per browser/device, not account-wide:
[appearance capture](../../assets/game/kings-table-appearance.jpg). The header
language selector switches English/German and is remembered per browser. Account
ID and persistent runes identify accounts/models when display names repeat; runes
are presentation only. See [account implementation](../../development/accounts.md).
