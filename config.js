// Paste your Google API keys between the quotes below, then save.
// The app works without keys too (you can plan between Metro stops), but the map and
// address search need them. Places uses the Maps key if its own is left blank.
// Walking and tuk directions open in Google Maps, which needs no key and costs nothing.
window.APP_CONFIG = {
  GOOGLE_MAPS_API_KEY: 'AIzaSyCGJZ7cTqzheMX967yo_fQauOczRIPTjYY',    // Maps JavaScript API: the map
  GOOGLE_PLACES_API_KEY: 'AIzaSyDTi8ehpfEwqr6yLrIR7fdZ3jXA7v7lbE4',  // Places API (New): address search

  // Feedback: each one becomes a row in a Google Sheet, through a Google Form linked to it. Paste the
  // form's "pre-filled link" here, made with Type = idea, Feedback = test, Email = test@example.com
  // (and, if you add a fourth question for app details, App = app). See FEEDBACK_SETUP.md.
  FEEDBACK_FORM_LINK: 'https://docs.google.com/forms/d/e/1FAIpQLSfWBOoV16KHz601W9ecE0cuAIy2f0NQbky7OLsUfwq_IVUwGQ/viewform?usp=pp_url&entry.719669150=idea&entry.551952738=test&entry.1041239358=test@example.com&entry.1955855004=app',

  // Accounts and saved routes (Google Firebase). Paste the web app settings from
  // Firebase console > Project settings > Your apps. Left blank, saved routes stay on the device.
  // See FIREBASE_SETUP.md.
  FIREBASE: {
    apiKey: '',
    authDomain: '',
    projectId: '',
    appId: ''
  }
};
