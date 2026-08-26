import fs from "fs";

import nodemailer from "nodemailer";

export interface GoogleConfig {
  spreadsheetId?: string;
  folderId?: string;
  formId?: string;
  responderUri?: string;
  accessToken?: string;
  configuredAt?: string;
  photosAlbumId?: string;
  photosAlbumUrl?: string;
}

const CONFIG_FILE = "./google_sheets_config.json";

export function getGoogleConfig(): GoogleConfig {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    } catch (e) {
      console.error("Error reading Google config:", e);
    }
  }
  return {};
}

export function saveGoogleConfig(config: GoogleConfig) {
  try {
    const current = getGoogleConfig();
    const updated = { ...current, ...config };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2));
    return updated;
  } catch (e) {
    console.error("Error saving Google config:", e);
    return config;
  }
}

// REST call helpers
async function makeGoogleRequest(url: string, method: string, token: string, body?: any) {
  const options: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  };
  if (body) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google API error ${res.status}: ${errText}`);
  }
  return res.json();
}

/**
 * Safely merge local and remote tributes without ever wiping or losing local data.
 */
export function mergeTributes(local: any[], remote: any[]): any[] {
  const map = new Map<string, any>();

  // 1. Load local items first into the Map
  for (const item of (local || [])) {
    if (!item) continue;
    const key = item.id || `key_${(item.name || "").trim()}_${(item.message || "").slice(0, 30)}`;
    map.set(key, { ...item });
  }

  // 2. Process remote items from Google Sheet
  for (const remoteItem of (remote || [])) {
    if (!remoteItem || (!remoteItem.name && !remoteItem.message)) continue;

    // Check if remote item matches an existing entry by ID or by exact (Name + Message)
    let matchedKey: string | null = null;
    if (remoteItem.id && map.has(remoteItem.id)) {
      matchedKey = remoteItem.id;
    } else {
      const rName = (remoteItem.name || "").trim().toLowerCase();
      const rMsg = (remoteItem.message || "").trim();
      for (const [k, v] of map.entries()) {
        const vName = (v.name || "").trim().toLowerCase();
        const vMsg = (v.message || "").trim();
        if (vName && rName && vName === rName && vMsg && rMsg && vMsg === rMsg) {
          matchedKey = k;
          break;
        }
      }
    }

    if (matchedKey) {
      const existing = map.get(matchedKey)!;
      map.set(matchedKey, {
        id: existing.id || remoteItem.id,
        name: remoteItem.name || existing.name,
        relationship: remoteItem.relationship || existing.relationship,
        message: remoteItem.message || existing.message,
        imageURL: remoteItem.imageURL || existing.imageURL,
        localUrl: existing.localUrl || remoteItem.localUrl || "",
        driveUrl: existing.driveUrl || remoteItem.driveUrl || "",
        audioURL: remoteItem.audioURL || existing.audioURL,
        timestamp: existing.timestamp || remoteItem.timestamp,
        likes: Math.max(existing.likes || 0, remoteItem.likes || 0),
        approved: existing.approved !== undefined ? existing.approved : (remoteItem.approved !== false)
      });
    } else {
      // New item present in Google Sheet but not local
      const newKey = remoteItem.id || `t_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      map.set(newKey, {
        id: newKey,
        name: remoteItem.name || "Anonymous",
        relationship: remoteItem.relationship || "Colleague/Friend",
        message: remoteItem.message || "",
        imageURL: remoteItem.imageURL || "",
        localUrl: remoteItem.localUrl || "",
        driveUrl: remoteItem.driveUrl || "",
        audioURL: remoteItem.audioURL || "",
        timestamp: remoteItem.timestamp || new Date().toISOString(),
        likes: remoteItem.likes || 0,
        approved: remoteItem.approved !== false
      });
    }
  }

  return Array.from(map.values());
}

/**
 * Safely merge local and remote gallery items without losing local photos.
 */
export function mergeGallery(local: any[], remote: any[]): any[] {
  const map = new Map<string, any>();

  for (const item of (local || [])) {
    if (!item || (!item.url && !item.localUrl)) continue;
    const key = item.id || `g_${item.url || item.localUrl}`;
    map.set(key, { ...item });
  }

  for (const remoteItem of (remote || [])) {
    if (!remoteItem || (!remoteItem.url && !remoteItem.localUrl)) continue;

    let matchedKey: string | null = null;
    if (remoteItem.id && map.has(remoteItem.id)) {
      matchedKey = remoteItem.id;
    } else {
      for (const [k, v] of map.entries()) {
        if ((v.url && remoteItem.url && v.url === remoteItem.url) || (v.localUrl && remoteItem.localUrl && v.localUrl === remoteItem.localUrl)) {
          matchedKey = k;
          break;
        }
      }
    }

    if (matchedKey) {
      const existing = map.get(matchedKey)!;
      // Preserve existing specific contributor credits unless remote has a new specific non-empty credit
      const resolvedCredit = (remoteItem.credit && remoteItem.credit.trim() && remoteItem.credit !== "Family Archive" && remoteItem.credit !== "Anonymous")
        ? remoteItem.credit
        : (existing.credit || remoteItem.credit || "Contributor");

      map.set(matchedKey, {
        id: existing.id || remoteItem.id,
        url: remoteItem.url || existing.url,
        localUrl: existing.localUrl || remoteItem.localUrl || "",
        driveUrl: existing.driveUrl || remoteItem.driveUrl || "",
        credit: resolvedCredit,
        timestamp: existing.timestamp || remoteItem.timestamp
      });
    } else {
      const newKey = remoteItem.id || `g_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      map.set(newKey, {
        id: newKey,
        url: remoteItem.url || remoteItem.localUrl || "",
        localUrl: remoteItem.localUrl || "",
        driveUrl: remoteItem.driveUrl || "",
        credit: remoteItem.credit || "Contributor",
        timestamp: remoteItem.timestamp || new Date().toISOString()
      });
    }
  }

  return Array.from(map.values());
}

/**
 * Automatically set up Drive Folder, Google Sheet with Tributes/Gallery tabs, and Google Form.
 */
export async function setupGoogleIntegration(
  token: string,
  initialTributes?: any[],
  initialGallery?: any[]
): Promise<GoogleConfig> {
  // 1. Create a Google Drive folder
  console.log("Creating Google Drive folder...");
  const folder = await makeGoogleRequest(
    "https://www.googleapis.com/drive/v3/files",
    "POST",
    token,
    {
      name: "Sunday Nwaubani Memorial Archive",
      mimeType: "application/vnd.google-apps.folder",
    }
  );
  const folderId = folder.id;

  // Make folder anyone-with-link-can-view so images or files in it are public
  try {
    await makeGoogleRequest(
      `https://www.googleapis.com/drive/v3/files/${folderId}/permissions`,
      "POST",
      token,
      {
        role: "reader",
        type: "anyone",
      }
    );
  } catch (e) {
    console.warn("Failed to set public folder permissions:", e);
  }

  // 2. Create the Spreadsheet inside the folder
  console.log("Creating Spreadsheet in Drive...");
  const sheetFile = await makeGoogleRequest(
    "https://www.googleapis.com/drive/v3/files",
    "POST",
    token,
    {
      name: "Sunday Nwaubani Memorial Database",
      mimeType: "application/vnd.google-apps.spreadsheet",
      parents: [folderId],
    }
  );
  const spreadsheetId = sheetFile.id;

  // Make Spreadsheet readable and editable to anyone with link (so owner/admins can edit/delete directly from Google Sheets easily)
  try {
    await makeGoogleRequest(
      `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions`,
      "POST",
      token,
      {
        role: "writer",
        type: "anyone",
      }
    );
  } catch (e) {
    console.warn("Failed to make spreadsheet shareable/writable:", e);
  }

  // 3. Create the Sheets (Tabs): Tributes and Gallery
  console.log("Adding worksheets Tributes and Gallery to spreadsheet...");
  await makeGoogleRequest(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    "POST",
    token,
    {
      requests: [
        {
          addSheet: {
            properties: {
              title: "Tributes",
            },
          },
        },
        {
          addSheet: {
            properties: {
              title: "Gallery",
            },
          },
        },
      ],
    }
  );

  // Initialize spreadsheet column headers
  console.log("Populating headers...");
  await makeGoogleRequest(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
    "POST",
    token,
    {
      valueInputOption: "USER_ENTERED",
      data: [
        {
          range: "Tributes!A1:I1",
          values: [
            [
              "ID",
              "Name",
              "Relationship",
              "Message",
              "Image_URL",
              "Timestamp",
              "Likes",
              "Approved",
              "Audio_URL",
            ],
          ],
        },
        {
          range: "Gallery!A1:D1",
          values: [["ID", "Image_URL", "Credit", "Timestamp"]],
        },
      ],
    }
  );

  // Automatically export and populate any initial local records into the new Spreadsheet
  if ((initialTributes && initialTributes.length > 0) || (initialGallery && initialGallery.length > 0)) {
    console.log(`Populating initial ${initialTributes?.length || 0} tributes and ${initialGallery?.length || 0} gallery photos into new Spreadsheet...`);
    try {
      await batchSyncAllToSheets(token, spreadsheetId, initialTributes || [], initialGallery || []);
    } catch (e: any) {
      console.warn("Failed to populate initial records during setup:", e.message);
    }
  }

  // 4. Create the Google Form (wrapped in try/catch to make the entire setup robust)
  let formId = "";
  let responderUri = "";
  try {
    console.log("Creating Google Form...");
    const form = await makeGoogleRequest(
      "https://forms.googleapis.com/v1/forms",
      "POST",
      token,
      {
        info: {
          title: "Sunday Nwaubani Memorial - Tribute Form",
          documentTitle: "Submit a Tribute",
        },
      }
    );
    formId = form.formId;
    responderUri = form.responderUri;

    // Add questions to the Google Form
    console.log("Adding questions to Google Form...");
    await makeGoogleRequest(
      `https://forms.googleapis.com/v1/forms/${formId}:batchUpdate`,
      "POST",
      token,
      {
        requests: [
          {
            createItem: {
              item: {
                title: "Your Name",
                questionItem: {
                  question: {
                    required: true,
                    textQuestion: {},
                  },
                },
              },
              location: { index: 0 },
            },
          },
          {
            createItem: {
              item: {
                title: "Relationship to Prof. Nwaubani",
                questionItem: {
                  question: {
                    required: true,
                    textQuestion: {},
                  },
                },
              },
              location: { index: 1 },
            },
          },
          {
            createItem: {
              item: {
                title: "Your Tribute Message",
                questionItem: {
                  question: {
                    required: true,
                    textQuestion: { paragraph: true },
                  },
                },
              },
              location: { index: 2 },
            },
          },
          {
            createItem: {
              item: {
                title: "Optional Image Link",
                questionItem: {
                  question: {
                    textQuestion: {},
                  },
                },
              },
              location: { index: 3 },
            },
          },
        ],
      }
    );

    // Move Form into our created Google Folder
    try {
      await makeGoogleRequest(
        `https://www.googleapis.com/drive/v3/files/${formId}?addParents=${folderId}`,
        "PATCH",
        token
      );
    } catch (e) {
      console.warn("Failed to move form into Drive folder:", e);
    }
  } catch (err: any) {
    console.warn("Failed to setup optional Google Form (proceeding with Spreadsheet sync):", err.message);
  }

  const config: GoogleConfig = {
    folderId,
    spreadsheetId,
    formId,
    responderUri,
    accessToken: token,
    configuredAt: new Date().toISOString(),
  };

  saveGoogleConfig(config);
  return config;
}

/**
 * Append tribute to Google Sheet
 */
export async function appendTributeToSheet(token: string, spreadsheetId: string, tribute: any) {
  const row = [
    tribute.id || "",
    tribute.name || "",
    tribute.relationship || "",
    tribute.message || "",
    tribute.imageURL || "",
    tribute.timestamp || new Date().toISOString(),
    tribute.likes || 0,
    tribute.approved !== false ? "TRUE" : "FALSE",
    tribute.audioURL || "",
  ];

  await makeGoogleRequest(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Tributes!A:I:append?valueInputOption=USER_ENTERED`,
    "POST",
    token,
    {
      values: [row],
    }
  );
}

/**
 * Append photo to Google Sheet Gallery
 */
export async function appendGalleryImageToSheet(token: string, spreadsheetId: string, item: any) {
  const row = [
    item.id || "",
    item.url || "",
    item.credit || "Anonymous",
    item.timestamp || new Date().toISOString(),
  ];

  await makeGoogleRequest(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Gallery!A:D:append?valueInputOption=USER_ENTERED`,
    "POST",
    token,
    {
      values: [row],
    }
  );
}

/**
 * Clear existing entries and write the entire collection of tributes and gallery items to Google Sheets
 */
export async function batchSyncAllToSheets(
  token: string,
  spreadsheetId: string,
  tributes: any[],
  gallery: any[]
) {
  // 1. Clear any old data starting from row 2
  console.log("Clearing old rows in spreadsheet...");
  await makeGoogleRequest(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchClear`,
    "POST",
    token,
    {
      ranges: ["Tributes!A2:I1000", "Gallery!A2:D1000"],
    }
  );

  // 2. Perform batch writing
  const dataPayload: any[] = [];

  if (tributes && tributes.length > 0) {
    const tributeRows = tributes.map((t) => [
      t.id || "",
      t.name || "",
      t.relationship || "",
      t.message || "",
      t.imageURL || "",
      t.timestamp || new Date().toISOString(),
      t.likes || 0,
      t.approved !== false ? "TRUE" : "FALSE",
      t.audioURL || "",
    ]);
    dataPayload.push({
      range: "Tributes!A2",
      values: tributeRows,
    });
  }

  if (gallery && gallery.length > 0) {
    const galleryRows = gallery.map((item) => [
      item.id || "",
      item.url || "",
      item.credit || "Anonymous",
      item.timestamp || new Date().toISOString(),
    ]);
    dataPayload.push({
      range: "Gallery!A2",
      values: galleryRows,
    });
  }

  if (dataPayload.length > 0) {
    console.log("Writing synchronized batches...");
    await makeGoogleRequest(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
      "POST",
      token,
      {
        valueInputOption: "USER_ENTERED",
        data: dataPayload,
      }
    );
  }
}

/**
 * Fetch all tributes and gallery items from Google Sheets
 */
export async function fetchFromSheets(token: string, spreadsheetId: string) {
  // Fetch Tributes
  console.log("Fetching Tributes sheet data...");
  let tributeRows: any[] = [];
  try {
    const tributesRes = await makeGoogleRequest(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Tributes!A2:I1000`,
      "GET",
      token
    );
    tributeRows = tributesRes.values || [];
  } catch (e: any) {
    console.warn("Failed or empty Tributes sheet read, returning empty list:", e.message);
  }

  const tributes = tributeRows.map((row: any) => ({
    id: row[0] || "t_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    name: row[1] || "Anonymous",
    relationship: row[2] || "Not specified",
    message: row[3] || "",
    imageURL: row[4] || "",
    timestamp: row[5] || new Date().toISOString(),
    likes: isNaN(parseInt(row[6])) ? 0 : parseInt(row[6]),
    approved: row[7] === "TRUE" || row[7] === true || row[7] === "true",
    audioURL: row[8] || "",
  }));

  // Fetch Gallery
  console.log("Fetching Gallery sheet data...");
  let galleryRows: any[] = [];
  try {
    const galleryRes = await makeGoogleRequest(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Gallery!A2:D1000`,
      "GET",
      token
    );
    galleryRows = galleryRes.values || [];
  } catch (e: any) {
    console.warn("Failed or empty Gallery sheet read, returning empty list:", e.message);
  }

  const gallery = galleryRows.map((row: any) => ({
    id: row[0] || "g_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    url: row[1] || "",
    credit: row[2] || "Anonymous",
    timestamp: row[3] || new Date().toISOString(),
  })).filter((item: any) => item.url); // filter out empty URLs

  return { tributes, gallery };
}

/**
 * Upload a binary buffer directly to Google Drive folder
 */
export async function uploadFileToGoogleDrive(
  token: string,
  folderId: string,
  fileBuffer: Buffer,
  fileName: string,
  mimeType: string = "image/jpeg"
) {
  const metadata = {
    name: fileName,
    parents: [folderId],
  };

  const boundary = "---------------------------google_drive_upload_boundary_" + Date.now();
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const metadataHeader = "Content-Type: application/json; charset=UTF-8\r\n\r\n";
  const fileHeader = `Content-Type: ${mimeType}\r\n\r\n`;

  const multipartBody = Buffer.concat([
    Buffer.from(delimiter + metadataHeader + JSON.stringify(metadata)),
    Buffer.from(delimiter + fileHeader),
    fileBuffer,
    Buffer.from(closeDelimiter),
  ]);

  const uploadRes = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,webContentLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
    }
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`Google Drive upload error ${uploadRes.status}: ${errText}`);
  }

  const fileData: any = await uploadRes.json();

  // Set file permission to reader for anyone so it is public
  try {
    await makeGoogleRequest(
      `https://www.googleapis.com/drive/v3/files/${fileData.id}/permissions`,
      "POST",
      token,
      {
        role: "reader",
        type: "anyone",
      }
    );
  } catch (permErr: any) {
    console.warn("Notice setting Google Drive file permissions:", permErr?.message || permErr);
  }

  const directUrl = `https://lh3.googleusercontent.com/d/${fileData.id}`;
  return {
    fileId: fileData.id,
    webViewLink: fileData.webViewLink || `https://drive.google.com/file/d/${fileData.id}/view`,
    webContentLink: fileData.webContentLink,
    directUrl,
  };
}

/**
 * Backup an image to Google Drive with credit/name in filename
 */
export async function backupImageToGoogleDrive(
  token: string,
  folderId: string,
  fileBuffer: Buffer,
  creditOrName: string,
  originalName: string = "photo.jpg",
  mimeType: string = "image/jpeg"
) {
  const safeCredit = (creditOrName || "Anonymous").replace(/[^a-zA-Z0-9_\- ]/g, "").trim().replace(/\s+/g, "_");
  const ext = originalName && originalName.includes(".") ? originalName.substring(originalName.lastIndexOf(".")) : ".jpg";
  const fileName = `${safeCredit}_${Date.now()}${ext}`;

  return await uploadFileToGoogleDrive(token, folderId, fileBuffer, fileName, mimeType);
}

/**
 * Send an email notification with attached image via Google Gmail API or Nodemailer SMTP
 */
export async function sendAutomaticEmailNotification(
  token: string | undefined,
  toEmail: string,
  subject: string,
  textBody: string,
  htmlBody: string,
  attachments: Array<{ filename: string; content: Buffer; contentType?: string }> = []
) {
  let sent = false;

  // 1. Try sending via Gmail API if OAuth token is available
  if (token) {
    try {
      const dummyTransporter = nodemailer.createTransport({
        streamTransport: true,
        newline: "windows",
        buffer: true,
      });

      const messageOptions = {
        from: `Prof. Sunday Nwaubani Memorial Platform <${toEmail}>`,
        to: toEmail,
        subject,
        text: textBody,
        html: htmlBody,
        attachments,
      };

      const info: any = await dummyTransporter.sendMail(messageOptions);
      const rawMimeBuffer: Buffer = info.message;

      const gmailRes = await fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "message/rfc822",
        },
        body: rawMimeBuffer,
      });

      if (gmailRes.ok) {
        console.log(`[Email Notification] Gmail API sent notification email to ${toEmail} with ${attachments.length} attachment(s).`);
        sent = true;
      } else {
        const errText = await gmailRes.text();
        console.warn(`[Email Notification] Gmail API returned ${gmailRes.status}: ${errText}`);
      }
    } catch (gErr: any) {
      console.warn(`[Email Notification] Gmail API dispatch error:`, gErr.message || gErr);
    }
  }

  // 2. Fallback to Nodemailer SMTP if configured and Gmail API was not used or failed
  if (!sent && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.SMTP_PASS !== "password") {
    try {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || "587"),
        secure: process.env.SMTP_SECURE === "true" || process.env.SMTP_PORT === "465",
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      });

      await transporter.sendMail({
        from: process.env.SMTP_USER,
        to: toEmail,
        subject,
        text: textBody,
        html: htmlBody,
        attachments,
      });
      console.log(`[Email Notification] SMTP sent notification email to ${toEmail} with ${attachments.length} attachment(s).`);
      sent = true;
    } catch (sErr: any) {
      console.warn(`[Email Notification] SMTP error:`, sErr.message || sErr);
    }
  }

  return sent;
}


