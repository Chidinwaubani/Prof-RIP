import express from "express";
import { createServer as createViteServer } from "vite";
import nodemailer from "nodemailer";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import multer from "multer";
import {
  getGoogleConfig,
  saveGoogleConfig,
  setupGoogleIntegration,
  appendTributeToSheet,
  appendGalleryImageToSheet,
  batchSyncAllToSheets,
  fetchFromSheets,
  mergeTributes,
  mergeGallery,
  backupImageToGoogleDrive,
  sendAutomaticEmailNotification,
} from "./google_drive_sheets.js";

dotenv.config();

const TRIBUTES_FILE = "./tributes_db.json";
const GALLERY_FILE = "./gallery_db.json";
const UPLOADS_DIR = path.join(process.cwd(), "uploads");

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || ".jpg";
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${Date.now()}_${Math.floor(Math.random() * 1000)}_${safeName}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });

function readLocalJSON(filePath: string, fallback: any) {
  if (fs.existsSync(filePath)) {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      console.error(`Error reading ${filePath}:`, e);
    }
  }
  return fallback;
}

function writeLocalJSON(filePath: string, data: any) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch (e) {
    console.error(`Error writing to ${filePath}:`, e);
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Initialize DBs if not existing
  if (!fs.existsSync(TRIBUTES_FILE)) {
    writeLocalJSON(TRIBUTES_FILE, []);
  }
  if (!fs.existsSync(GALLERY_FILE)) {
    writeLocalJSON(GALLERY_FILE, []);
  }

  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));

  // Canonical Domain Redirect Middleware: Route legacy Cloud Run URLs to primary domain
  app.use((req, res, next) => {
    const rawHost = (req.headers["x-forwarded-host"] || req.headers.host || "").toString().toLowerCase();
    const host = rawHost.split(":")[0];

    const isDevOrPreview =
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.startsWith("ais-dev-") ||
      host.startsWith("ais-pre-");

    if (
      !isDevOrPreview &&
      (host.includes("memorial-dr-sunday-nwaubani") ||
        (host.endsWith(".run.app") && host !== "prof-nwaubani.ai.studio"))
    ) {
      const redirectUrl = `https://prof-nwaubani.ai.studio${req.originalUrl || req.url}`;
      console.log(`[Domain Redirect] 301 Redirect: ${host}${req.url} -> ${redirectUrl}`);
      return res.redirect(301, redirectUrl);
    }

    next();
  });

  app.use("/uploads", express.static(UPLOADS_DIR));

  // Health check endpoint for Cloud Run and proxy probes
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/api/admin/verify", (req, res) => {
    const { password } = req.body;
    if (password === process.env.ADMIN_PASSWORD) {
      res.json({ success: true });
    } else {
      res.status(401).json({ success: false, message: "Invalid password" });
    }
  });

  // Firebase Singleton Manager for Server
  let cachedFbDb: any = null;
  let cachedFbAuth: any = null;
  let lastFirestoreSyncTime = 0;
  const FIRESTORE_SYNC_INTERVAL_MS = 30000; // Sync at most once every 30 seconds

  async function getFirebaseDb() {
    if (cachedFbDb) return cachedFbDb;
    if (!fs.existsSync("./firebase-applet-config.json")) return null;
    try {
      const { initializeApp, getApps } = await import("firebase/app");
      const { getAuth, signInAnonymously } = await import("firebase/auth");
      const { getFirestore } = await import("firebase/firestore");

      const firebaseCfg = JSON.parse(fs.readFileSync("./firebase-applet-config.json", "utf8"));
      const dbId = firebaseCfg.firestoreDatabaseId || undefined;

      const existingApps = getApps();
      const fbApp = existingApps.length > 0 ? existingApps[0] : initializeApp(firebaseCfg, "server_firebase_singleton");
      cachedFbAuth = getAuth(fbApp);

      if (!cachedFbAuth.currentUser) {
        try {
          await Promise.race([
            signInAnonymously(cachedFbAuth),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Auth timeout")), 2500))
          ]);
        } catch (authErr: any) {
          // Ignore auth rate limits or timeouts in server environment
        }
      }

      cachedFbDb = getFirestore(fbApp, dbId);
      return cachedFbDb;
    } catch (err: any) {
      return null;
    }
  }

  // Helper to sync with Firebase Firestore
  async function syncFirestoreTributes(localList: any[], force: boolean = false) {
    const now = Date.now();
    if (!force && now - lastFirestoreSyncTime < FIRESTORE_SYNC_INTERVAL_MS) {
      return localList;
    }
    lastFirestoreSyncTime = now;

    if (fs.existsSync("./firebase-applet-config.json")) {
      try {
        const fbDb = await getFirebaseDb();
        if (!fbDb) return localList;

        const { collection, getDocs } = await import("firebase/firestore");
        const snapshot = await Promise.race([
          getDocs(collection(fbDb, "tributes")),
          new Promise<any>((_, reject) => setTimeout(() => reject(new Error("Docs timeout")), 3000))
        ]);

        if (snapshot && !snapshot.empty) {
          const remoteTributes: any[] = [];
          snapshot.docs.forEach((doc: any) => {
            const data = doc.data();
            remoteTributes.push({
              id: doc.id,
              ...data,
              timestamp: data.timestamp ? (typeof data.timestamp.toDate === 'function' ? data.timestamp.toDate().toISOString() : (data.timestamp || new Date().toISOString())) : new Date().toISOString()
            });
          });

          const merged = mergeTributes(localList, remoteTributes);
          writeLocalJSON(TRIBUTES_FILE, merged);
          console.log(`[Data Flow | Server Firestore Sync] Successfully synced ${remoteTributes.length} Firestore tributes. Total merged: ${merged.length}`);
          return merged;
        }
      } catch (err: any) {
        // Silently fall back to local database if network or auth error occurs
      }
    }
    return localList;
  }

  // Initial boot sync
  syncFirestoreTributes(readLocalJSON(TRIBUTES_FILE, []), true).catch(() => {});

  let lastFirestoreGallerySyncTime = 0;

  async function syncFirestoreGallery(localList: any[], force: boolean = false) {
    const now = Date.now();
    if (!force && now - lastFirestoreGallerySyncTime < FIRESTORE_SYNC_INTERVAL_MS) {
      return localList;
    }
    lastFirestoreGallerySyncTime = now;

    if (fs.existsSync("./firebase-applet-config.json")) {
      try {
        const fbDb = await getFirebaseDb();
        if (!fbDb) return localList;

        const { collection, getDocs } = await import("firebase/firestore");
        const snapshot = await Promise.race([
          getDocs(collection(fbDb, "gallery")),
          new Promise<any>((_, reject) => setTimeout(() => reject(new Error("Docs timeout")), 3000))
        ]);

        if (snapshot && !snapshot.empty) {
          const remoteGallery: any[] = [];
          snapshot.docs.forEach((doc: any) => {
            const data = doc.data();
            remoteGallery.push({
              id: doc.id,
              ...data,
              timestamp: data.timestamp ? (typeof data.timestamp.toDate === 'function' ? data.timestamp.toDate().toISOString() : (data.timestamp || new Date().toISOString())) : new Date().toISOString()
            });
          });

          const merged = mergeGallery(localList, remoteGallery);
          writeLocalJSON(GALLERY_FILE, merged);
          console.log(`[Data Flow | Server Firestore Gallery Sync] Successfully synced ${remoteGallery.length} Firestore photos. Total merged: ${merged.length}`);
          return merged;
        }
      } catch (err: any) {
        // Silently fall back to local database if network or auth error occurs
      }
    }
    return localList;
  }

  async function seedLocalToFirestore() {
    if (!fs.existsSync("./firebase-applet-config.json")) return;
    try {
      const fbDb = await getFirebaseDb();
      if (!fbDb) return;

      const { doc, setDoc } = await import("firebase/firestore");
      const tributes = readLocalJSON(TRIBUTES_FILE, []);
      const gallery = readLocalJSON(GALLERY_FILE, []);

      // Batch in parallel with timeout to prevent blocking startup
      const tributePromises = tributes.map((t: any) =>
        Promise.race([
          setDoc(doc(fbDb, "tributes", t.id), t, { merge: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000))
        ]).catch(() => {})
      );
      const galleryPromises = gallery.map((g: any) =>
        Promise.race([
          setDoc(doc(fbDb, "gallery", g.id), g, { merge: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000))
        ]).catch(() => {})
      );

      await Promise.allSettled([...tributePromises, ...galleryPromises]);
      console.log(`[Data Flow | Firestore Seed] Completed background push of ${tributes.length} tributes and ${gallery.length} gallery items to Firebase Firestore!`);
    } catch (err: any) {
      // Silently handle seed errors
    }
  }

  syncFirestoreGallery(readLocalJSON(GALLERY_FILE, []), true).catch(() => {});
  setTimeout(() => { seedLocalToFirestore().catch(() => {}); }, 2000);

  // PUBLIC READ ENDPOINTS
  app.get("/api/tributes", async (req, res) => {
    let local = readLocalJSON(TRIBUTES_FILE, []);
    
    // Attempt fresh sync from Firestore DB with a 1.5s maximum timeout
    try {
      local = await Promise.race([
        syncFirestoreTributes(local),
        new Promise<any[]>((resolve) => setTimeout(() => resolve(local), 1500))
      ]);
    } catch (e) {}

    const gConfig = getGoogleConfig();
    const clientToken = req.headers["x-google-oauth-token"] as string;
    const activeToken = clientToken || gConfig.accessToken;

    console.log(`[Data Flow | Server GET /api/tributes] Reading JSON database (${local.length} records).`);

    if (gConfig.spreadsheetId && activeToken) {
      try {
        console.log(`[Data Flow | Server GET /api/tributes] Fetching live rows from Google Sheets (${gConfig.spreadsheetId})...`);
        const { tributes: remote } = await fetchFromSheets(activeToken, gConfig.spreadsheetId);
        if (remote && remote.length > 0) {
          const merged = mergeTributes(local, remote);
          writeLocalJSON(TRIBUTES_FILE, merged);
          console.log(`[Data Flow | Server GET /api/tributes] Successfully merged local + Google Sheets. Total: ${merged.length} records.`);
          return res.json(merged);
        }
      } catch (err: any) {
        console.warn("[Data Flow | Server GET /api/tributes] Live Google Sheets tributes fetch notice (using local fallback):", err.message);
      }
    }
    res.json(local);
  });

  app.get("/api/gallery", async (req, res) => {
    let local = readLocalJSON(GALLERY_FILE, []);
    try {
      local = await Promise.race([
        syncFirestoreGallery(local),
        new Promise<any[]>((resolve) => setTimeout(() => resolve(local), 1500))
      ]);
    } catch (e) {}

    const gConfig = getGoogleConfig();
    const clientToken = req.headers["x-google-oauth-token"] as string;
    const activeToken = clientToken || gConfig.accessToken;

    console.log(`[Data Flow | Server GET /api/gallery] Reading local JSON database (${local.length} items).`);

    if (gConfig.spreadsheetId && activeToken) {
      try {
        console.log(`[Data Flow | Server GET /api/gallery] Fetching live photos from Google Sheets (${gConfig.spreadsheetId})...`);
        const { gallery: remote } = await fetchFromSheets(activeToken, gConfig.spreadsheetId);
        if (remote && remote.length > 0) {
          const merged = mergeGallery(local, remote);
          writeLocalJSON(GALLERY_FILE, merged);
          console.log(`[Data Flow | Server GET /api/gallery] Successfully merged local + Google Sheets gallery. Total: ${merged.length} items.`);
          return res.json(merged);
        }
      } catch (err: any) {
        console.warn("[Data Flow | Server GET /api/gallery] Live Google Sheets gallery fetch notice (using local fallback):", err.message);
      }
    } else {
      console.log(`[Data Flow | Server GET /api/gallery] Serving ${local.length} local gallery items.`);
    }
    res.json(local);
  });

  // PUBLIC WRITE/SUBMIT ENDPOINTS
  app.post("/api/tributes/submit", async (req, res) => {
    const { name, relationship, message, imageURL, audioURL, localUrl } = req.body;

    console.log(`[Data Flow | Server POST /api/tributes/submit] Incoming tribute from "${name || "Anonymous"}" (${relationship || "Not specified"})`);

    const gConfig = getGoogleConfig();
    const token = (req.headers['x-google-oauth-token'] as string) || gConfig.accessToken;

    let finalDriveUrl = "";
    let imageBufferToAttach: Buffer | null = null;
    let imageFileName = "tribute_photo.jpg";

    // Attempt to extract/read image buffer for Drive backup & email attachment
    const targetImg = localUrl || imageURL;
    if (targetImg) {
      try {
        if (targetImg.startsWith("/uploads/") || (!targetImg.startsWith("http") && fs.existsSync(path.join(process.cwd(), targetImg.replace(/^\//, ""))))) {
          const localFilePath = path.join(process.cwd(), targetImg.replace(/^\//, ""));
          if (fs.existsSync(localFilePath)) {
            imageBufferToAttach = fs.readFileSync(localFilePath);
            imageFileName = path.basename(localFilePath);
          }
        } else if (targetImg.startsWith("http")) {
          const resp = await fetch(targetImg, { headers: { "User-Agent": "Mozilla/5.0" } });
          if (resp.ok) {
            imageBufferToAttach = Buffer.from(await resp.arrayBuffer());
          }
        }
      } catch (imgErr: any) {
        console.warn("[Data Flow | Server POST /api/tributes/submit] Notice reading image buffer:", imgErr.message);
      }
    }

    // Google Drive Image Backup
    if (gConfig.folderId && token && imageBufferToAttach) {
      try {
        const driveBackup = await backupImageToGoogleDrive(
          token,
          gConfig.folderId,
          imageBufferToAttach,
          name || "Anonymous",
          imageFileName
        );
        finalDriveUrl = driveBackup.webViewLink || driveBackup.directUrl;
        console.log(`[Data Flow | Server POST /api/tributes/submit] Backed up tribute photo to Google Drive: ${finalDriveUrl}`);
      } catch (dErr: any) {
        console.warn("[Data Flow | Server POST /api/tributes/submit] Google Drive backup notice:", dErr.message);
      }
    }

    const tributes = readLocalJSON(TRIBUTES_FILE, []);
    const newTribute = {
      id: "t_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      name: name || "Anonymous",
      relationship: relationship || "Not specified",
      message: message || "",
      imageURL: imageURL || "",
      localUrl: localUrl || "",
      driveUrl: finalDriveUrl,
      audioURL: audioURL || "",
      timestamp: new Date().toISOString(),
      likes: 0,
      approved: true,
    };

    tributes.push(newTribute);
    writeLocalJSON(TRIBUTES_FILE, tributes);
    console.log(`[Data Flow | Server POST /api/tributes/submit] Saved tribute ${newTribute.id} to local database. New local count: ${tributes.length}`);

    // Sync to Firebase Firestore
    if (fs.existsSync("./firebase-applet-config.json")) {
      try {
        const fbDb = await getFirebaseDb();
        if (fbDb) {
          const { doc, setDoc } = await import("firebase/firestore");
          await setDoc(doc(fbDb, "tributes", newTribute.id), newTribute, { merge: true });
          console.log(`[Data Flow | Server POST /api/tributes/submit] Successfully synced tribute ${newTribute.id} to Firebase Firestore!`);
        }
      } catch (fbErr: any) {
        console.warn(`[Data Flow | Server POST /api/tributes/submit] Firebase Firestore auto-sync notice:`, fbErr?.message || fbErr);
      }
    }

    // Send to Google Sheet if Google Setup is complete and we have an active token
    if (gConfig.spreadsheetId && token) {
      try {
        console.log(`[Data Flow | Server POST /api/tributes/submit] Auto-syncing tribute ${newTribute.id} to Google Sheets...`);
        await appendTributeToSheet(token, gConfig.spreadsheetId, newTribute);
        console.log(`[Data Flow | Server POST /api/tributes/submit] Google Sheets auto-sync succeeded for tribute ${newTribute.id}`);
      } catch (err: any) {
        console.warn(`[Data Flow | Server POST /api/tributes/submit] Google Sheets auto-sync notice:`, err.message);
      }
    }

    // Send Automatic Email Notification with attached image & message details
    const emailSubject = `[Memorial Platform] New Tribute from ${newTribute.name}`;
    const emailText = `
New Tribute Submitted for Prof. Sunday Nwaubani

Contributor: ${newTribute.name} (${newTribute.relationship})
Date: ${newTribute.timestamp}

Message:
${newTribute.message}

Links & Backups:
- Local/Platform Image: ${newTribute.localUrl || newTribute.imageURL || "None"}
- Google Drive Backup: ${newTribute.driveUrl || "Not linked"}
- Audio Attachment: ${newTribute.audioURL || "None"}
    `.trim();

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; padding: 20px; border: 1px solid #eee; border-radius: 8px;">
        <h2 style="color: #1a365d;">New Tribute Submitted for Prof. Sunday Nwaubani</h2>
        <p><strong>From:</strong> ${newTribute.name} <span style="color: #666;">(${newTribute.relationship})</span></p>
        <p><strong>Date:</strong> ${new Date(newTribute.timestamp).toLocaleString()}</p>
        <div style="background: #f7fafc; padding: 15px; border-left: 4px solid #3182ce; margin: 15px 0; border-radius: 4px; white-space: pre-wrap;">${newTribute.message}</div>
        ${newTribute.driveUrl ? `<p><strong>Google Drive Backup:</strong> <a href="${newTribute.driveUrl}" target="_blank">View File in Drive</a></p>` : ""}
        <p style="font-size: 12px; color: #888;">This is an automated real-time backup notification from the Prof. Sunday Nwaubani Memorial Platform.</p>
      </div>
    `;

    const attachments = imageBufferToAttach ? [{ filename: imageFileName, content: imageBufferToAttach, contentType: "image/jpeg" }] : [];

    sendAutomaticEmailNotification(token, "chidiubani@gmail.com", emailSubject, emailText, emailHtml, attachments).catch((e) => {
      console.warn("Email dispatch notice:", e?.message || e);
    });

    res.json({ success: true, data: newTribute });
  });

  // FILE UPLOAD ENDPOINT
  app.post("/api/upload", upload.single("image"), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No image file provided" });
      }

      const creditOrName = req.body.credit || req.body.name || "Anonymous";
      const localUrl = `/uploads/${req.file.filename}`;
      let driveUrl = "";

      // Back up photo to Google Drive if configured
      const gConfig = getGoogleConfig();
      const token = (req.headers["x-google-oauth-token"] as string) || gConfig.accessToken;
      if (gConfig.folderId && token) {
        try {
          const fileBuffer = fs.readFileSync(req.file.path);
          const driveBackup = await backupImageToGoogleDrive(
            token,
            gConfig.folderId,
            fileBuffer,
            creditOrName,
            req.file.originalname,
            req.file.mimetype
          );
          driveUrl = driveBackup.webViewLink || driveBackup.directUrl;
          console.log(`Backed up uploaded image to Google Drive for ${creditOrName}: ${driveUrl}`);
        } catch (dErr: any) {
          console.warn("Notice: Google Drive photo backup skipped or failed:", dErr.message);
        }
      }

      res.json({
        success: true,
        url: localUrl,
        localUrl,
        driveUrl,
        filename: req.file.filename,
      });
    } catch (err: any) {
      console.error("File upload error:", err);
      res.status(500).json({ error: err.message || "Failed to process image upload" });
    }
  });

  app.post("/api/gallery/submit", upload.single("image"), async (req, res) => {
    try {
      let url = req.body.url;
      let credit = req.body.credit || "Anonymous";
      let localUrl = req.body.localUrl || "";
      let driveUrl = req.body.driveUrl || "";

      if (req.file) {
        localUrl = `/uploads/${req.file.filename}`;
        if (!url) url = localUrl;

        // Backup file to Google Drive folder with credit in filename
        const gConfig = getGoogleConfig();
        const token = (req.headers["x-google-oauth-token"] as string) || gConfig.accessToken;
        if (gConfig.folderId && token) {
          try {
            const fileBuffer = fs.readFileSync(req.file.path);
            const driveBackup = await backupImageToGoogleDrive(
              token,
              gConfig.folderId,
              fileBuffer,
              credit,
              req.file.originalname,
              req.file.mimetype
            );
            driveUrl = driveBackup.webViewLink || driveBackup.directUrl;
            console.log(`[Gallery Submit] Backed up photo to Google Drive for ${credit}: ${driveUrl}`);
          } catch (dErr: any) {
            console.warn("[Gallery Submit] Google Drive backup notice:", dErr.message);
          }
        }
      }

      // If client sent a URL (e.g. ImgBB) without direct file attachment, download copy locally & upload backup to Google Drive
      if (url) {
        if (!localUrl && url.startsWith("http")) {
          try {
            const fetchRes = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
            if (fetchRes.ok) {
              const buf = Buffer.from(await fetchRes.arrayBuffer());
              const cleanFileName = `gal_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
              const localPath = path.join(UPLOADS_DIR, cleanFileName);
              fs.writeFileSync(localPath, buf);
              localUrl = `/uploads/${cleanFileName}`;

              // Google Drive Backup
              const gConfig = getGoogleConfig();
              const token = (req.headers["x-google-oauth-token"] as string) || gConfig.accessToken;
              if (gConfig.folderId && token && !driveUrl) {
                try {
                  const driveBackup = await backupImageToGoogleDrive(
                    token,
                    gConfig.folderId,
                    buf,
                    credit,
                    cleanFileName
                  );
                  driveUrl = driveBackup.webViewLink || driveBackup.directUrl;
                } catch (e: any) {
                  console.warn("[Gallery Submit] Drive backup error:", e.message);
                }
              }
            }
          } catch (dlErr: any) {
            console.warn("[Gallery Submit] Notice downloading image copy:", dlErr.message);
          }
        }
      }

      if (!url && !localUrl) {
        return res.status(400).json({ error: "Image URL or file is required" });
      }

      const gallery = readLocalJSON(GALLERY_FILE, []);
      const newPhoto = {
        id: "g_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
        url: url || localUrl,
        localUrl: localUrl || url,
        driveUrl: driveUrl || "",
        credit: credit || "Anonymous",
        timestamp: new Date().toISOString(),
      };

      gallery.unshift(newPhoto);
      writeLocalJSON(GALLERY_FILE, gallery);

      // Sync to Firebase Firestore
      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, setDoc } = await import("firebase/firestore");
            await setDoc(doc(fbDb, "gallery", newPhoto.id), newPhoto, { merge: true });
            console.log(`[Gallery Submit] Successfully synced photo ${newPhoto.id} to Firebase Firestore!`);
          }
        } catch (fbErr: any) {
          console.warn("[Gallery Submit] Firebase Firestore auto-sync notice:", fbErr?.message || fbErr);
        }
      }

      // Sync to Google Sheet if set up
      const gConfig = getGoogleConfig();
      const token = (req.headers["x-google-oauth-token"] as string) || gConfig.accessToken;
      if (gConfig.spreadsheetId && token) {
        try {
          console.log("Auto-syncing photo to Google Sheets Gallery...");
          await appendGalleryImageToSheet(token, gConfig.spreadsheetId, newPhoto);
        } catch (err: any) {
          console.warn("Google Sheet gallery auto-sync failed:", err.message);
        }
      }

      // Send Automatic Email Notification with attached photo
      try {
        let photoBuffer: Buffer | null = null;
        let photoFileName = "shared_photo.jpg";

        if (req.file) {
          photoBuffer = fs.readFileSync(req.file.path);
          photoFileName = req.file.originalname || "shared_photo.jpg";
        } else if (newPhoto.localUrl && fs.existsSync(path.join(process.cwd(), newPhoto.localUrl.replace(/^\//, "")))) {
          const lp = path.join(process.cwd(), newPhoto.localUrl.replace(/^\//, ""));
          photoBuffer = fs.readFileSync(lp);
          photoFileName = path.basename(lp);
        } else if (newPhoto.url && newPhoto.url.startsWith("http")) {
          const resp = await fetch(newPhoto.url);
          if (resp.ok) photoBuffer = Buffer.from(await resp.arrayBuffer());
        }

        const emailSubject = `[Memorial Gallery] New Photo Shared by ${newPhoto.credit}`;
        const emailText = `
New Photo Shared for Prof. Sunday Nwaubani Memorial Gallery

Shared By: ${newPhoto.credit}
Date: ${newPhoto.timestamp}

Backups & Links:
- Local Platform URL: ${newPhoto.localUrl || newPhoto.url}
- Google Drive Backup: ${newPhoto.driveUrl || "Not linked"}
        `.trim();

        const emailHtml = `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; padding: 20px; border: 1px solid #eee; border-radius: 8px;">
            <h2 style="color: #1a365d;">New Photo Shared for Memorial Gallery</h2>
            <p><strong>Shared By:</strong> ${newPhoto.credit}</p>
            <p><strong>Date:</strong> ${new Date(newPhoto.timestamp).toLocaleString()}</p>
            ${newPhoto.driveUrl ? `<p><strong>Google Drive Backup:</strong> <a href="${newPhoto.driveUrl}" target="_blank">View in Drive Folder</a></p>` : ""}
            <p style="font-size: 12px; color: #888;">This is an automated real-time backup notification from the Prof. Sunday Nwaubani Memorial Platform.</p>
          </div>
        `;

        const attachments = photoBuffer ? [{ filename: photoFileName, content: photoBuffer, contentType: "image/jpeg" }] : [];

        sendAutomaticEmailNotification(token, "chidiubani@gmail.com", emailSubject, emailText, emailHtml, attachments).catch((e) => {
          console.warn("[Gallery Submit] Email dispatch notice:", e?.message || e);
        });
      } catch (eNotice: any) {
        console.warn("[Gallery Submit] Email preparation notice:", eNotice?.message || eNotice);
      }

      res.json({ success: true, data: newPhoto });
    } catch (err: any) {
      console.error("Gallery submit error:", err);
      res.status(500).json({ error: err.message || "Failed to submit photo to gallery" });
    }
  });

  // BACKUP ALL IMAGES TO GOOGLE DRIVE ENDPOINT
  app.post("/api/admin/backup-drive", async (req, res) => {
    const gConfig = getGoogleConfig();
    const token = (req.headers["x-google-oauth-token"] as string) || (req.body && req.body.token) || gConfig.accessToken;

    if (!token) {
      return res.status(401).json({ error: "Google OAuth access token is required to backup to Google Drive" });
    }
    if (!gConfig.folderId) {
      return res.status(400).json({ error: "Google Drive Folder has not been created yet. Set up Google Integration first." });
    }

    try {
      const gallery = readLocalJSON(GALLERY_FILE, []);
      const tributes = readLocalJSON(TRIBUTES_FILE, []);
      let galleryBackedUp = 0;
      let tributesBackedUp = 0;

      for (const item of gallery) {
        if (!item.driveUrl && (item.localUrl || item.url)) {
          try {
            let buffer: Buffer | null = null;
            if (item.localUrl && fs.existsSync(path.join(process.cwd(), item.localUrl.replace(/^\//, "")))) {
              buffer = fs.readFileSync(path.join(process.cwd(), item.localUrl.replace(/^\//, "")));
            } else if (item.url) {
              const resp = await fetch(item.url);
              if (resp.ok) buffer = Buffer.from(await resp.arrayBuffer());
            }

            if (buffer) {
              const driveRes = await backupImageToGoogleDrive(token, gConfig.folderId, buffer, item.credit || "Family_Archive", "photo.jpg");
              item.driveUrl = driveRes.webViewLink || driveRes.directUrl;
              galleryBackedUp++;
            }
          } catch (e: any) {
            console.warn(`Gallery item ${item.id} backup notice:`, e.message);
          }
        }
      }

      for (const t of tributes) {
        if (!t.driveUrl && (t.localUrl || t.imageURL)) {
          try {
            let buffer: Buffer | null = null;
            if (t.localUrl && fs.existsSync(path.join(process.cwd(), t.localUrl.replace(/^\//, "")))) {
              buffer = fs.readFileSync(path.join(process.cwd(), t.localUrl.replace(/^\//, "")));
            } else if (t.imageURL) {
              const resp = await fetch(t.imageURL);
              if (resp.ok) buffer = Buffer.from(await resp.arrayBuffer());
            }

            if (buffer) {
              const driveRes = await backupImageToGoogleDrive(token, gConfig.folderId, buffer, `Tribute_${t.name || "Anonymous"}`, "tribute.jpg");
              t.driveUrl = driveRes.webViewLink || driveRes.directUrl;
              tributesBackedUp++;
            }
          } catch (e: any) {
            console.warn(`Tribute item ${t.id} backup notice:`, e.message);
          }
        }
      }

      writeLocalJSON(GALLERY_FILE, gallery);
      writeLocalJSON(TRIBUTES_FILE, tributes);

      // Trigger background sync to Firebase Firestore
      seedLocalToFirestore().catch(() => {});

      res.json({
        success: true,
        message: `Successfully backed up ${galleryBackedUp} gallery photos and ${tributesBackedUp} tribute photos to Google Drive folder!`,
        folderId: gConfig.folderId,
        galleryBackedUp,
        tributesBackedUp,
      });
    } catch (err: any) {
      console.error("Backup to Google Drive error:", err);
      res.status(500).json({ error: err.message || "Failed to backup images to Google Drive" });
    }
  });

  // ADMIN ENDPOINT: MANUAL FULL FIRESTORE SYNC
  app.post("/api/admin/sync-firestore", async (req, res) => {
    try {
      if (!fs.existsSync("./firebase-applet-config.json")) {
        return res.status(400).json({ error: "Firebase configuration is missing." });
      }
      const tributes = readLocalJSON(TRIBUTES_FILE, []);
      const gallery = readLocalJSON(GALLERY_FILE, []);

      // Force two-way sync
      await seedLocalToFirestore();
      const updatedTributes = await syncFirestoreTributes(tributes, true);
      const updatedGallery = await syncFirestoreGallery(gallery, true);

      res.json({
        success: true,
        message: `Synced ${updatedTributes.length} tributes and ${updatedGallery.length} gallery photos with Firebase Firestore!`,
        tributesCount: updatedTributes.length,
        galleryCount: updatedGallery.length,
      });
    } catch (err: any) {
      console.error("Firestore sync error:", err);
      res.status(500).json({ error: err.message || "Failed to sync with Firebase Firestore" });
    }
  });

  app.post("/api/tributes/like", (req, res) => {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: "Missing tribute id" });

    const tributes = readLocalJSON(TRIBUTES_FILE, []);
    const item = tributes.find((t: any) => t.id === id);
    if (item) {
      item.likes = (item.likes || 0) + 1;
      writeLocalJSON(TRIBUTES_FILE, tributes);
      return res.json({ success: true, likes: item.likes });
    }
    res.status(404).json({ error: "Tribute not found" });
  });

  // ADMIN ENDPOINTS (Drive & Sheets Administration)
  app.get("/api/admin/config", (req, res) => {
    res.json(getGoogleConfig());
  });

  // UPDATE TRIBUTE BY ID
  app.put("/api/admin/tributes/:id", async (req, res) => {
    const { id } = req.params;
    const { name, relationship, message, imageURL, approved } = req.body;
    const tributes = readLocalJSON(TRIBUTES_FILE, []);
    const item = tributes.find((t: any) => t.id === id);
    if (item) {
      if (name !== undefined) item.name = name;
      if (relationship !== undefined) item.relationship = relationship;
      if (message !== undefined) item.message = message;
      if (imageURL !== undefined) item.imageURL = imageURL;
      if (approved !== undefined) item.approved = approved === true || approved === "true";
      
      writeLocalJSON(TRIBUTES_FILE, tributes);

      // Sync updated item to Firebase Firestore
      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, setDoc } = await import("firebase/firestore");
            await setDoc(doc(fbDb, "tributes", item.id), item, { merge: true });
            console.log(`[Admin Update] Synced tribute ${item.id} update to Firestore.`);
          }
        } catch (fbErr: any) {
          console.warn("[Admin Update] Firestore sync notice:", fbErr?.message || fbErr);
        }
      }

      // Auto-sync back to Google Sheet if set up
      let googleSync = "not_configured";
      const gConfig = getGoogleConfig();
      const clientToken = req.headers["x-google-oauth-token"] as string;
      const activeToken = clientToken || gConfig.accessToken;

      if (gConfig.spreadsheetId && activeToken) {
        try {
          const gallery = readLocalJSON(GALLERY_FILE, []);
          await batchSyncAllToSheets(activeToken, gConfig.spreadsheetId, tributes, gallery);
          googleSync = "success";
        } catch (e: any) {
          console.warn("Auto-syncing PUT changes failed:", e.message);
          googleSync = "failed: " + e.message;
        }
      }

      return res.json({ success: true, data: item, googleSync });
    }
    res.status(404).json({ error: "Tribute not found" });
  });

  // DELETE TRIBUTE BY ID
  app.delete("/api/admin/tributes/:id", async (req, res) => {
    const { id } = req.params;
    let tributes = readLocalJSON(TRIBUTES_FILE, []);
    const initialLength = tributes.length;
    tributes = tributes.filter((t: any) => t.id !== id);
    if (tributes.length < initialLength) {
      writeLocalJSON(TRIBUTES_FILE, tributes);

      // Sync deletion to Firebase Firestore
      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, deleteDoc } = await import("firebase/firestore");
            await deleteDoc(doc(fbDb, "tributes", id));
            console.log(`[Admin Delete] Deleted tribute ${id} from Firestore.`);
          }
        } catch (fbErr: any) {
          console.warn("[Admin Delete] Firestore tribute deletion notice:", fbErr?.message || fbErr);
        }
      }

      // Auto-sync back to Google Sheet if set up
      let googleSync = "not_configured";
      const gConfig = getGoogleConfig();
      const clientToken = req.headers["x-google-oauth-token"] as string;
      const activeToken = clientToken || gConfig.accessToken;

      if (gConfig.spreadsheetId && activeToken) {
        try {
          const gallery = readLocalJSON(GALLERY_FILE, []);
          await batchSyncAllToSheets(activeToken, gConfig.spreadsheetId, tributes, gallery);
          googleSync = "success";
        } catch (e: any) {
          console.warn("Auto-syncing DELETE tribute failed:", e.message);
          googleSync = "failed: " + e.message;
        }
      }

      return res.json({ success: true, message: `Tribute ${id} deleted successfully`, googleSync });
    }
    res.status(404).json({ error: "Tribute not found" });
  });

  // UPDATE GALLERY ITEM CREDIT / METADATA
  app.put("/api/admin/gallery/:id", async (req, res) => {
    const { id } = req.params;
    const { credit, url, localUrl } = req.body;
    let gallery = readLocalJSON(GALLERY_FILE, []);
    const item = gallery.find((g: any) => g.id === id);

    if (item) {
      if (credit !== undefined && credit.trim()) item.credit = credit.trim();
      if (url !== undefined) item.url = url;
      if (localUrl !== undefined) item.localUrl = localUrl;

      writeLocalJSON(GALLERY_FILE, gallery);

      // Sync update to Firebase Firestore
      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, setDoc } = await import("firebase/firestore");
            await setDoc(doc(fbDb, "gallery", item.id), item, { merge: true });
            console.log(`[Admin Update] Synced gallery item ${item.id} credit ("${item.credit}") to Firestore.`);
          }
        } catch (fbErr: any) {
          console.warn("[Admin Update] Firestore gallery sync notice:", fbErr?.message || fbErr);
        }
      }

      // Auto-sync back to Google Sheet if set up
      let googleSync = "not_configured";
      const gConfig = getGoogleConfig();
      const clientToken = req.headers["x-google-oauth-token"] as string;
      const activeToken = clientToken || gConfig.accessToken;

      if (gConfig.spreadsheetId && activeToken) {
        try {
          const tributes = readLocalJSON(TRIBUTES_FILE, []);
          await batchSyncAllToSheets(activeToken, gConfig.spreadsheetId, tributes, gallery);
          googleSync = "success";
        } catch (e: any) {
          console.warn("Auto-syncing PUT gallery failed:", e.message);
          googleSync = "failed: " + e.message;
        }
      }

      return res.json({ success: true, data: item, googleSync });
    }
    res.status(404).json({ error: "Gallery item not found" });
  });

  app.post("/api/gallery/update-credit", async (req, res) => {
    const { id, credit } = req.body;
    if (!id || !credit || !credit.trim()) {
      return res.status(400).json({ error: "id and credit are required" });
    }
    let gallery = readLocalJSON(GALLERY_FILE, []);
    const item = gallery.find((g: any) => g.id === id);

    if (item) {
      item.credit = credit.trim();
      writeLocalJSON(GALLERY_FILE, gallery);

      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, setDoc } = await import("firebase/firestore");
            await setDoc(doc(fbDb, "gallery", item.id), item, { merge: true });
          }
        } catch (e) {}
      }
      return res.json({ success: true, data: item });
    }
    res.status(404).json({ error: "Gallery item not found" });
  });

  // DELETE GALLERY ITEM BY ID
  app.delete("/api/admin/gallery/:id", async (req, res) => {
    const { id } = req.params;
    let gallery = readLocalJSON(GALLERY_FILE, []);
    const initialLength = gallery.length;
    gallery = gallery.filter((item: any) => item.id !== id);
    if (gallery.length < initialLength) {
      writeLocalJSON(GALLERY_FILE, gallery);

      // Sync deletion to Firebase Firestore
      if (fs.existsSync("./firebase-applet-config.json")) {
        try {
          const fbDb = await getFirebaseDb();
          if (fbDb) {
            const { doc, deleteDoc } = await import("firebase/firestore");
            await deleteDoc(doc(fbDb, "gallery", id));
            console.log(`[Admin Delete] Deleted gallery photo ${id} from Firestore.`);
          }
        } catch (fbErr: any) {
          console.warn("[Admin Delete] Firestore gallery photo deletion notice:", fbErr?.message || fbErr);
        }
      }

      // Auto-sync back to Google Sheet if set up
      let googleSync = "not_configured";
      const gConfig = getGoogleConfig();
      const clientToken = req.headers["x-google-oauth-token"] as string;
      const activeToken = clientToken || gConfig.accessToken;

      if (gConfig.spreadsheetId && activeToken) {
        try {
          const tributes = readLocalJSON(TRIBUTES_FILE, []);
          await batchSyncAllToSheets(activeToken, gConfig.spreadsheetId, tributes, gallery);
          googleSync = "success";
        } catch (e: any) {
          console.warn("Auto-syncing DELETE gallery item failed:", e.message);
          googleSync = "failed: " + e.message;
        }
      }

      return res.json({ success: true, message: `Gallery photo ${id} deleted successfully`, googleSync });
    }
    res.status(404).json({ error: "Gallery item not found" });
  });

  app.post("/api/admin/save-token", (req, res) => {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: "Token is required" });
    }
    const updated = saveGoogleConfig({ accessToken: token });
    res.json({ success: true, config: updated });
  });

  app.post("/api/admin/save-config", (req, res) => {
    const { spreadsheetId, folderId, formId, responderUri, photosAlbumId, photosAlbumUrl } = req.body;
    const config: any = {};
    if (spreadsheetId !== undefined) config.spreadsheetId = spreadsheetId;
    if (folderId !== undefined) config.folderId = folderId;
    if (formId !== undefined) config.formId = formId;
    if (responderUri !== undefined) config.responderUri = responderUri;
    if (photosAlbumId !== undefined) config.photosAlbumId = photosAlbumId;
    if (photosAlbumUrl !== undefined) config.photosAlbumUrl = photosAlbumUrl;

    const updated = saveGoogleConfig(config);
    res.json({ success: true, config: updated });
  });

  app.post("/api/admin/setup-google", async (req, res) => {
    const { token } = req.body;
    const gToken = token || getGoogleConfig().accessToken;
    if (!gToken) {
      return res.status(401).json({ error: "No active Google OAuth access token found" });
    }

    try {
      const tributes = readLocalJSON(TRIBUTES_FILE, []);
      const gallery = readLocalJSON(GALLERY_FILE, []);
      const newConfig = await setupGoogleIntegration(gToken, tributes, gallery);
      res.json({ success: true, config: newConfig });
    } catch (err: any) {
      console.error("Google setup error:", err);
      res.status(500).json({ error: err.message || "Failed to setup Google Integration" });
    }
  });

  app.post("/api/admin/sync", async (req, res) => {
    const { token } = req.body;
    const gConfig = getGoogleConfig();
    const gToken = token || gConfig.accessToken;

    if (!gToken) {
      return res.status(401).json({ error: "Google OAuth access token is required to sync" });
    }
    if (!gConfig.spreadsheetId) {
      return res.status(400).json({ error: "Google Spreadsheet has not been created yet" });
    }

    try {
      const localTributes = readLocalJSON(TRIBUTES_FILE, []);
      const localGallery = readLocalJSON(GALLERY_FILE, []);

      // Read remote spreadsheet data
      let remoteTributes: any[] = [];
      let remoteGallery: any[] = [];
      try {
        const remote = await fetchFromSheets(gToken, gConfig.spreadsheetId);
        remoteTributes = remote.tributes || [];
        remoteGallery = remote.gallery || [];
      } catch (e: any) {
        console.warn("Notice: Fetching remote before sync failed, proceeding with local set:", e.message);
      }

      // Merge local & remote safely
      const mergedTributes = mergeTributes(localTributes, remoteTributes);
      const mergedGallery = mergeGallery(localGallery, remoteGallery);

      // Save merged to local JSON DB
      writeLocalJSON(TRIBUTES_FILE, mergedTributes);
      writeLocalJSON(GALLERY_FILE, mergedGallery);

      // Push full merged dataset to Google Sheets
      await batchSyncAllToSheets(gToken, gConfig.spreadsheetId, mergedTributes, mergedGallery);

      // Save active token
      saveGoogleConfig({ accessToken: gToken });

      res.json({ success: true, countTributes: mergedTributes.length, countGallery: mergedGallery.length });
    } catch (err: any) {
      console.error("Batch sync failed:", err);
      res.status(500).json({ error: err.message || "Failed to fully synchronize with Google Sheets" });
    }
  });

  app.post("/api/admin/pull", async (req, res) => {
    const { token } = req.body;
    const gConfig = getGoogleConfig();
    const gToken = token || gConfig.accessToken;

    if (!gToken) {
      return res.status(401).json({ error: "Google OAuth access token is required to pull and sync from spreadsheet" });
    }
    if (!gConfig.spreadsheetId) {
      return res.status(400).json({ error: "Google Spreadsheet has not been created or linked yet" });
    }

    try {
      const localTributes = readLocalJSON(TRIBUTES_FILE, []);
      const localGallery = readLocalJSON(GALLERY_FILE, []);

      const { tributes: remoteTributes, gallery: remoteGallery } = await fetchFromSheets(gToken, gConfig.spreadsheetId);

      // Merge remote into local safely (NEVER erasing local records)
      const mergedTributes = mergeTributes(localTributes, remoteTributes);
      const mergedGallery = mergeGallery(localGallery, remoteGallery);

      writeLocalJSON(TRIBUTES_FILE, mergedTributes);
      writeLocalJSON(GALLERY_FILE, mergedGallery);

      // Push merged back to Google Sheets so Sheets also contains all local items
      await batchSyncAllToSheets(gToken, gConfig.spreadsheetId, mergedTributes, mergedGallery);

      // Save token back as active
      saveGoogleConfig({ accessToken: gToken });

      res.json({ success: true, countTributes: mergedTributes.length, countGallery: mergedGallery.length });
    } catch (err: any) {
      console.error("Batch pull from sheet failed:", err);
      res.status(500).json({ error: err.message || "Failed to pull and synchronize from Google Sheet" });
    }
  });

  // GOOGLE PHOTOS API ENDPOINT
  app.get("/api/google-photos", async (req, res) => {
    const gConfig = getGoogleConfig();
    const clientToken = req.headers["x-google-oauth-token"] as string;
    const activeToken = clientToken || gConfig.accessToken;

    const albumId = (req.query.albumId as string) || gConfig.photosAlbumId;
    const albumUrl = gConfig.photosAlbumUrl || "";

    if (!albumId) {
      // If there is no album ID but they saved a URL, return the URL so the client can show link
      return res.json({ mediaItems: [], albumUrl });
    }

    if (!activeToken) {
      return res.json({ mediaItems: [], albumUrl, warning: "Authorization token missing or expired" });
    }

    try {
      console.log(`Fetching Google Photos media items for album ID: ${albumId}`);
      const photosRes = await fetch("https://photoslibrary.googleapis.com/v1/mediaItems:search", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${activeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          albumId,
          pageSize: 100, // Fetch up to 100 items
        }),
      });

      if (!photosRes.ok) {
        const errorText = await photosRes.text();
        console.warn(`Google Photos API returned error: ${photosRes.status} ${errorText}`);
        return res.json({ mediaItems: [], albumUrl, error: `API ${photosRes.status}: ${errorText}` });
      }

      const data: any = await photosRes.json();
      return res.json({
        mediaItems: data.mediaItems || [],
        albumUrl
      });
    } catch (err: any) {
      console.error("Failed to query Google Photos Library:", err.message);
      return res.json({ mediaItems: [], albumUrl, error: err.message });
    }
  });

  // CLEAN URL & HTML FILE ALIASES
  app.get(["/tributes", "/tributes.html"], (req, res) => {
    const distFile = path.join(process.cwd(), "dist", "tributes.html");
    if (fs.existsSync(distFile)) {
      return res.sendFile(distFile);
    }
    res.sendFile(path.join(process.cwd(), "tributes.html"));
  });

  app.get(["/biography", "/biography.html"], (req, res) => {
    const distFile = path.join(process.cwd(), "dist", "biography.html");
    if (fs.existsSync(distFile)) {
      return res.sendFile(distFile);
    }
    res.sendFile(path.join(process.cwd(), "biography.html"));
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
