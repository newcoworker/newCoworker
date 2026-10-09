/**
 * BA Fitness clinic sheets: push a new patient row into the clinic call flow.
 *
 * Paste this into each of these three spreadsheets. Each file has its own
 * Apps Script project and its own script properties, so do all three steps
 * on each one.
 *
 *   1. New Jersey Weight Loss Company
 *      https://docs.google.com/spreadsheets/d/1Tkrjlaw9ja-q8d9POQjft1gqVDMsjj-b6IQqnqLJnSI
 *   2. Eros Vitality
 *      https://docs.google.com/spreadsheets/d/1_9n-2eJeK6wLQ_KNa4k427SxJUaZhsbkY5cjTPPime8
 *   3. Dane Functional Health
 *      https://docs.google.com/spreadsheets/d/1vq2cHQnbVWmS1vyuTi6SJRBctBbyFEO1BzXLZm1QyAA
 *
 * Where to paste:
 *   Open the spreadsheet, then Extensions > Apps Script. Replace the
 *   contents of Code.gs with this file and save. That creates a script
 *   bound to the spreadsheet. A standalone script will not see the sheet.
 *
 * Secret (do not paste the secret into this file):
 *   Project Settings (the gear) > Script properties > Add script property.
 *   Property: CLINIC_SHEET_WEBHOOK_SECRET
 *   Value: the same string set on the server as
 *   CLINIC_SHEET_WEBHOOK_SECRET. Add it on all three spreadsheets.
 *
 * Then choose setupTrigger in the function dropdown and Run it once.
 * Approve the permissions. The installable onEdit trigger runs as you, so
 * it can read the sheet and call the webhook. A simple onEdit cannot use
 * UrlFetchApp.
 *
 * The minute poll stays as a backup. This push uses no Sheets API quota.
 */

var WEBHOOK_URL = "https://www.newcoworker.com/api/webhooks/clinic-sheet-row"; // pragma: allowlist secret

function setupTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "onClinicSheetEdit") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("onClinicSheetEdit")
    .forSpreadsheet(SpreadsheetApp.getActive())
    .onEdit()
    .create();
}

function onClinicSheetEdit(e) {
  try {
    if (!e || !e.range) return;
    var secret = PropertiesService.getScriptProperties().getProperty("CLINIC_SHEET_WEBHOOK_SECRET");
    if (!secret) {
      console.error("clinic-sheet webhook: set script property CLINIC_SHEET_WEBHOOK_SECRET");
      return;
    }

    var sheet = e.range.getSheet();
    var row = e.range.getRow();
    if (row < 2) return;

    var lastCol = sheet.getLastColumn();
    if (lastCol < 1) return;
    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    var values = sheet.getRange(row, 1, 1, lastCol).getValues()[0];

    // Skip rows with no phone-like cell so a completion mark (SENT or X)
    // on an empty row does not post. A real patient row still posts, and
    // the server dedupes a phone it has already sent.
    var hasPhone = values.some(function (v) {
      return v && /\+?[\d\s().-]{7,}/.test(String(v));
    });
    if (!hasPhone) return;

    var payload = {
      spreadsheetId: SpreadsheetApp.getActive().getId(),
      sheetGid: sheet.getSheetId(),
      sheetRow: row,
      sheetTitle: sheet.getName(),
      headers: headers,
      values: values
    };

    var response = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "X-Clinic-Sheet-Secret": secret },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    var code = response.getResponseCode();
    if (code < 200 || code >= 300) {
      console.error("clinic-sheet webhook HTTP " + code + ": " + response.getContentText());
    }
  } catch (err) {
    console.error("clinic-sheet webhook failed: " + err);
  }
}
