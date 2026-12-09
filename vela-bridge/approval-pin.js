'use strict';
// The approval key pinned for phone-signed answers to permission prompts (permissions.js), compiled into
// the installed bridge. It is the public key of Yair's Vela approval key, the same one vela-oss pins in
// `tooling/scripts/approvalKey.json` for the policy applier. No config key and no file outside the build
// changes it at runtime: a rotation is a commit on session-patches plus a reinstall by the Vela CEO
// (`bridgeReinstall.ts run`), and the install refuses a key that differs from the gate's approvalKey.json.
// `fingerprint` is the SHA-256 of the DER SPKI; a mismatch, or null in both, makes every answer refused.
// Residual risk: the checkout and the installed app bundle are files of the same user (see tap.js caller scope).

module.exports = Object.freeze({
  spki: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEXULggx9y5U36xY9P9xXBa3ZSHinVGV4sSKneLQ+61DpfNVJBzMd5+Vu/E2hUF7OFNF8daZNyelVXzVPb/9+Y0w==',
  fingerprint: '91c347530aa1e38376550dac4081575ffad05ddeb2b70d075705f5b3917142a8',
});
