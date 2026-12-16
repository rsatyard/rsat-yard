// RSAT Yard settings for the phone app and the old github.io address.
// The yard's data is in the company's own PostgreSQL database on the yard server (yard.rsatalke.ai).
// Firebase is no longer used: the app talks only to the yard server (yard-db.js).
window.YARD_DB = true;

// The yard server's public address. The phone app signs in with Microsoft through it and reads and saves
// all data through it. The old website address (github.io) forwards people here.
window.SSO_URL = "https://yard.rsatalke.ai";

// No Firebase settings: left empty on purpose.
window.FIREBASE_CONFIG = {};

// Link shown on the website so staff can download the Android app.
window.APK_URL = "https://github.com/rsatyard/rsat-yard/releases/latest/download/RSAT-Yard.apk";

// GitHub repository the Android app checks for a newer version.
window.UPDATE_REPO = "rsatyard/rsat-yard";

// Office website address, used for the Approve link in access-request emails.
window.SITE_URL = "https://yard.rsatalke.ai/";

// EmailJS (emailjs.com) emails the admin when someone asks for access. Leave empty to turn it off.
// These are browser keys, not secrets. Set the template's "To Email" to the admin's address.
window.EMAILJS = {
  serviceId: "",
  templateId: "",
  publicKey: "",
};
