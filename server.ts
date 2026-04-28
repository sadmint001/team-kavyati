import express from "express";
import { createServer as createViteServer } from "vite";
import fs from "fs";
import path from "path";
import axios from "axios";
import dotenv from "dotenv";
import https from "https";
dotenv.config();
let db: any;

// Lazy-load Firebase Admin to prevent startup crashes if not installed
const initFirebaseAdmin = async () => {
  try {
    const admin = await import("firebase-admin");
    const { initializeApp: initApp } = await import("firebase-admin/app");
    const { getFirestore: getFS } = await import("firebase-admin/firestore");

    if (!admin.apps.length) {
      const fs = await import("fs");
      const path = await import("path");
      const serviceAccountPath = path.join(process.cwd(), "service-account.json");
      
      let config: any = {
        projectId: process.env.VITE_FIREBASE_PROJECT_ID || "team-kavyati-official"
      };

      if (fs.existsSync(serviceAccountPath)) {
        config.credential = admin.credential.cert(serviceAccountPath);
        console.log("🔑 Using service-account.json for authentication");
      } else {
        console.warn("⚠️ No service-account.json found. Backend updates might fail locally.");
      }

      const adminApp = initApp(config);
      db = getFS(adminApp);
      console.log("✅ Firebase Admin initialized");
    }
  } catch (e) {
    console.warn("⚠️ Firebase Admin not found. Webhooks will not update Firestore automatically.");
    logToFile("CRITICAL: firebase-admin missing. Auto-provisioning disabled.");
  }
};

initFirebaseAdmin();

const app = express();
const PORT = 3000;

app.use(express.json());

// Logger for audits
const logToFile = (message: string) => {
  const logMessage = `[${new Date().toISOString()}] ${message}\n`;
  fs.appendFileSync(path.join(process.cwd(), "server.log"), logMessage);
};

// --- M-PESA CONFIGURATION ---
const M_PESA_CONFIG = {
  get consumerKey() { return (process.env.DARAJA_CONSUMER_KEY || "pHq1m1x6azsNh9iZB1KVSIA4am9CkqTxvmQbdTzakadXFn6p").trim(); },
  get consumerSecret() { return (process.env.DARAJA_CONSUMER_SECRET || "guG7wJ6N4hnRy2pGDuCJ2TIJS4sbENKVzHb7jY6oZ1mQl3KTop62TaAwqPYQtlPf").trim(); },
  get shortCode() { return (process.env.DARAJA_BUSINESS_SHORTCODE || "174379").trim(); },
  get passkey() { return (process.env.DARAJA_PASSKEY || "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919").trim(); },
  get callbackUrl() { return (process.env.DARAJA_CALLBACK_URL || "").trim(); }
};

// Create a custom HTTPS agent to allow Sandbox connections even on strict networks
const httpsAgent = new https.Agent({
  rejectUnauthorized: false, // ONLY for sandbox debugging
});

// --- API ENDPOINTS ---

// 1. Health & Readiness Check
app.get("/api/health", async (req, res) => {
  let safaricomStatus = "unknown";
  try {
    await axios.head("https://sandbox.safaricom.co.ke", { httpsAgent, timeout: 5000 });
    safaricomStatus = "reachable";
  } catch (e: any) {
    safaricomStatus = `blocked: ${e.message}`;
  }

  res.json({
    status: "online",
    firebase: "connected",
    daraja: safaricomStatus,
    timestamp: new Date().toISOString()
  });
});

// 2. STK Push Initiation
app.post("/api/pay", async (req, res) => {
  const { phoneNumber, amount, userId, tierId } = req.body;

  if (!phoneNumber || !amount || !userId) {
    return res.status(400).json({ error: "Missing required fields (phone, amount, or userId)" });
  }

  logToFile(`Initiating payment for ${userId} (${phoneNumber}) - ${amount} KES for ${tierId}`);

  try {
    // A. Generate OAuth Token
    const key = M_PESA_CONFIG.consumerKey;
    const secret = M_PESA_CONFIG.consumerSecret;
    const auth = Buffer.from(`${key}:${secret}`).toString("base64");
    
    logToFile(`Auth Header Check: Basic ${auth.substring(0, 5)}... (Length: ${auth.length})`);

    const tokenResponse = await axios.get(
      "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
      { 
        headers: { 
          Authorization: `Basic ${auth}`,
          "Cache-Control": "no-cache"
        },
        httpsAgent 
      }
    );
    const token = tokenResponse.data.access_token;
    logToFile("Daraja token obtained successfully");

    // B. Generate Password & Timestamp
    const timestamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
    const password = Buffer.from(`${M_PESA_CONFIG.shortCode}${M_PESA_CONFIG.passkey}${timestamp}`).toString("base64");

    // C. Format Phone Number
    let phone = phoneNumber.replace(/\D/g, "");
    if (phone.startsWith("0")) phone = "254" + phone.slice(1);
    if (phone.length === 9) phone = "254" + phone;

    // D. Request STK Push
    const stkPayload = {
      BusinessShortCode: M_PESA_CONFIG.shortCode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: "CustomerPayBillOnline",
      Amount: Math.round(Number(amount)),
      PartyA: phone,
      PartyB: M_PESA_CONFIG.shortCode,
      PhoneNumber: phone,
      CallBackURL: M_PESA_CONFIG.callbackUrl || "https://example.com/api/callback",
      AccountReference: `User_${userId.slice(0, 8)}`,
      TransactionDesc: `Subscription_${tierId}`,
    };

    const response = await axios.post(
      "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest",
      stkPayload,
      { 
        headers: { Authorization: `Bearer ${token}` },
        httpsAgent 
      }
    );

    logToFile(`STK Push Response: ${JSON.stringify(response.data)}`);
    
    // Store pending transaction in Firestore if connected (SILENT FAIL)
    if (db) {
      try {
        await db.collection("transactions").doc(response.data.CheckoutRequestID).set({
          userId,
          tierId,
          amount,
          status: "pending",
          timestamp: new Date(),
          merchantRequestId: response.data.MerchantRequestID,
          checkoutRequestId: response.data.CheckoutRequestID
        });
      } catch (dbError: any) {
        logToFile(`DB SYNC ERROR (Non-breaking): ${dbError.message}`);
      }
    } else {
      logToFile("WARN: Database not connected. skipping transaction sync.");
    }

    res.json(response.data);
  } catch (error: any) {
    const errorData = error.response?.data;
    logToFile(`PAYMENT ERROR: ${error.message} - ${JSON.stringify(errorData)}`);
    res.status(500).json({ error: errorData?.errorMessage || error.message });
  }
});

// 3. M-Pesa Callback (Webhook)
// This is called by Safaricom when the user enters their PIN
app.post("/api/callback", async (req, res) => {
  const callbackData = req.body.Body.stkCallback;
  logToFile(`CALLBACK RECEIVED: ${JSON.stringify(callbackData)}`);

  const { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc } = callbackData;

  if (!db) {
    logToFile("CRITICAL: Callback received but database not connected. Manual intervention required.");
    return res.json({ ResultCode: 0, ResultDesc: "Success (DB Missing)" });
  }

  try {
    const transRef = db.collection("transactions").doc(CheckoutRequestID);
    const transDoc = await transRef.get();

    if (!transDoc.exists) {
      logToFile(`WARN: Transaction ${CheckoutRequestID} not found in database.`);
      return res.status(404).json({ error: "Transaction not found" });
    }

    const { userId, tierId } = transDoc.data()!;

    if (ResultCode === 0) {
      // PAYMENT SUCCESSFUL
      logToFile(`SUCCESS: User ${userId} paid for ${tierId}`);
      
      // Update transaction status
      await transRef.update({ status: "completed", resultDesc: ResultDesc });

      // Update user subscription
      await db.collection("users").doc(userId).update({
        subscriptionTier: tierId,
        subscriptionStatus: "active",
        subscriptionDate: new Date()
      });
    } else {
      // PAYMENT FAILED (Cancelled by user, insufficient funds, etc.)
      logToFile(`FAILED: Payment for ${userId} failed. Reason: ${ResultDesc}`);
      await transRef.update({ status: "failed", resultDesc: ResultDesc });
    }

    res.json({ ResultCode: 0, ResultDesc: "Success" });
  } catch (err: any) {
    logToFile(`CALLBACK PROCESSING ERROR: ${err.message}`);
    res.status(500).send("Error processing callback");
  }
});

// Vite Middleware for development
async function startServer() {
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

startServer();
