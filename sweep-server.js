/**
 * ═══════════════════════════════════════════════════════════
 *  SWEEP MARKETPLACE — BACKEND SERVER
 *  Node.js + Express + Stripe + Checkr
 * ═══════════════════════════════════════════════════════════
 */

require("dotenv").config();

const express    = require("express");
const Stripe     = require("stripe");
const axios      = require("axios");
const cors       = require("cors");
const helmet     = require("helmet");
const rateLimit  = require("express-rate-limit");

const app    = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_URL || "*" }));

// Stripe webhooks need raw body — BEFORE express.json()
app.post("/api/webhooks/stripe", express.raw({ type: "application/json" }), handleStripeWebhook);
app.post("/api/webhooks/checkr", express.raw({ type: "application/json" }), handleCheckrWebhook);

app.use(express.json());

const globalLimit    = rateLimit({ windowMs: 15*60*1000, max: 200 });
const sensitiveLimit = rateLimit({ windowMs: 60*60*1000, max: 20, message: { error: "Too many requests." } });
app.use(globalLimit);

// Server-side price tables — never trust client totals
const BASE   = { standard:8900, deep:14900, moveout:17900, airbnb:8900, office:12900, eco:9900 };
const MULTS  = { studio:1.0, "2bed":1.3, "3bed":1.6, "4bed":2.0, large:2.5 };
const ADDONS = { fridge:2500, oven:2500, laundry:2000, windows:3500, cabinets:3000, garage:4500 };
const NAMES  = { standard:"Standard Clean", deep:"Deep Clean", moveout:"Move In / Move Out",
                 airbnb:"Airbnb Turnover",  office:"Office Clean", eco:"Eco-Friendly Clean" };

// ── Health check ──────────────────────────────────────────────
app.get("/", (req, res) => res.json({
  status: "Sweep backend running ✅",
  stripe: process.env.STRIPE_SECRET_KEY ? "connected ✅" : "MISSING ❌",
  checkr: process.env.CHECKR_API_KEY    ? "connected ✅" : "not set (optional)",
}));

// ── POST /api/create-checkout-session ─────────────────────────
app.post("/api/create-checkout-session", async (req, res) => {
  try {
    const { serviceKey, sizeKey, addons=[], promoApplied, isMembership, customerDetails={} } = req.body;
    const origin = process.env.FRONTEND_URL || "http://localhost:4000";

    if (isMembership) {
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        mode: "subscription",
        customer_email: customerDetails.email || undefined,
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: { name: "Sweep Monthly Membership" },
            unit_amount: 3000,
            recurring: { interval: "month" },
          },
          quantity: 1,
        }],
        subscription_data: {
          add_invoice_items: [{
            price_data: {
              currency: "usd",
              product_data: { name: "Sweep Onboarding Fee (one-time)" },
              unit_amount: 15000,
            },
          }],
          metadata: { customerName: customerDetails.name || "" },
        },
        success_url: `${origin}?payment=success&type=membership`,
        cancel_url:  `${origin}?payment=cancelled`,
      });
      return res.json({ url: session.url });
    }

    if (!BASE[serviceKey]) return res.status(400).json({ error: `Unknown service: ${serviceKey}` });

    const base     = BASE[serviceKey];
    const mult     = MULTS[sizeKey] || 1.0;
    const addonAmt = addons.reduce((s,k) => s + (ADDONS[k]||0), 0);
    const total    = Math.round(base * mult) + addonAmt;

    const lineItems = [{
      price_data: {
        currency: "usd",
        product_data: { name: NAMES[serviceKey],
          description: [sizeKey && `Size: ${sizeKey}`, addons.length && `Add-ons: ${addons.join(", ")}`].filter(Boolean).join(" · ") || undefined },
        unit_amount: total,
      },
      quantity: 1,
    }];

    if (promoApplied) {
      lineItems.push({
        price_data: {
          currency: "usd",
          product_data: { name: "🎉 FIRST20 — First-time discount" },
          unit_amount: -2000,
        },
        quantity: 1,
      });
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      customer_email: customerDetails.email || undefined,
      line_items: lineItems,
      metadata: {
        serviceKey, sizeKey: sizeKey||"", addons: addons.join(","),
        customerName: customerDetails.name||"", address: customerDetails.address||"",
        date: customerDetails.date||"", notes: customerDetails.notes||"",
      },
      success_url: `${origin}?payment=success&type=booking`,
      cancel_url:  `${origin}?payment=cancelled`,
    });

    res.json({ url: session.url });

  } catch (err) {
    console.error("Stripe error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/cleaner-apply ───────────────────────────────────
app.post("/api/cleaner-apply", sensitiveLimit, async (req, res) => {
  try {
    const { firstName, lastName, email, phone, city, state, zipcode,
            dob, ssn, idType, experience, availability, services, bio } = req.body;

    if (!firstName || !lastName || !email || !dob || !ssn)
      return res.status(400).json({ error: "Missing required fields." });

    const ssnClean = ssn.replace(/\D/g,"");
    if (ssnClean.length !== 9) return res.status(400).json({ error: "Invalid SSN." });

    console.log(`New application: ${firstName} ${lastName} <${email}>`);

    let candidateId = "demo_" + Date.now();
    let reportId    = "demo_report_" + Date.now();

    if (process.env.CHECKR_API_KEY) {
      const auth = { auth: { username: process.env.CHECKR_API_KEY, password: "" } };
      const cand   = await axios.post("https://api.checkr.com/v1/candidates",
        { first_name:firstName, last_name:lastName, email, phone, dob, ssn:ssnClean, zipcode }, auth);
      candidateId = cand.data.id;
      const report = await axios.post("https://api.checkr.com/v1/reports",
        { package: process.env.CHECKR_PACKAGE||"tasker_plus", candidate_id:candidateId }, auth);
      reportId = report.data.id;
      console.log(`Checkr report created: ${reportId}`);
    }

    res.json({ success:true, candidateId, reportId });

  } catch (err) {
    const msg = err.response?.data?.error || err.message;
    console.error("Apply error:", msg);
    res.status(err.response?.status||500).json({ error: msg });
  }
});

// ── GET /api/bgc-status/:reportId ────────────────────────────
app.get("/api/bgc-status/:reportId", async (req, res) => {
  try {
    const r = await axios.get(`https://api.checkr.com/v1/reports/${req.params.reportId}`,
      { auth: { username: process.env.CHECKR_API_KEY, password:"" } });
    res.json({ status: r.data.status, completedAt: r.data.completed_at });
  } catch (err) {
    res.status(500).json({ error: "Could not fetch report." });
  }
});

// ── Stripe webhook handler ────────────────────────────────────
async function handleStripeWebhook(req, res) {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) { return res.status(400).send(`Webhook Error: ${err.message}`); }

  console.log(`Stripe event: ${event.type}`);
  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    console.log(`✅ Payment confirmed — ${s.customer_email}, $${s.amount_total/100}`);
    // TODO: save booking to DB, send confirmation email
  }
  if (event.type === "customer.subscription.created") {
    console.log(`✅ Membership started — ${event.data.object.id}`);
    // TODO: grant membership in DB
  }
  if (event.type === "invoice.payment_failed") {
    console.log(`❌ Payment failed — ${event.data.object.customer_email}`);
    // TODO: send retry email
  }
  res.json({ received: true });
}

// ── Checkr webhook handler ────────────────────────────────────
async function handleCheckrWebhook(req, res) {
  try {
    const event = JSON.parse(req.body.toString());
    const report = event.data?.object;
    console.log(`Checkr: ${event.type} — ${report?.status}`);
    if (event.type === "report.completed") {
      if (report.status === "clear")   console.log(`✅ Clear — grant badge: ${report.candidate_id}`);
      if (report.status === "consider") console.log(`⚠️  Review needed: ${report.candidate_id}`);
      // TODO: update DB, send emails
    }
    res.json({ received: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
}


// ── Serve sweep.html directly from backend ────────────────────
// Copy sweep.html into this folder, then visit http://localhost:4000
const path = require("path");
app.use(express.static(path.join(__dirname)));
// Handle payment return URLs
app.get("/success", (req, res) => res.sendFile(path.join(__dirname, "sweep.html")));

// ── Start ─────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`\n🚀 Sweep backend → http://localhost:${PORT}`);
  console.log(`   Stripe: ${process.env.STRIPE_SECRET_KEY ? "✅" : "❌ STRIPE_SECRET_KEY missing"}`);
  console.log(`   Checkr: ${process.env.CHECKR_API_KEY    ? "✅" : "⚠️  CHECKR_API_KEY not set"}\n`);
});

module.exports = app;
