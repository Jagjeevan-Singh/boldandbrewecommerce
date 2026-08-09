const functions = require('firebase-functions');
const Razorpay = require('razorpay');
const cors = require('cors')({ origin: true });
const crypto = require('crypto');
const axios = require('axios');
const nodemailer = require('nodemailer');
// Initialize the Firebase Admin SDK for server-side Firestore access
const admin = require('firebase-admin');

// 1. Initialize Admin SDK (for Firestore access)
admin.initializeApp();
const db = admin.firestore();

// 2. Lazy Razorpay initializer: avoid reading functions.config() at module load time
// because missing config values will throw and cause the function to crash before
// it can respond to preflight requests. We read the keys inside handlers.
function getRazorpayInstance() {
  try {
    const cfg = functions.config && functions.config().razorpay ? functions.config().razorpay : null;
    if (!cfg || !cfg.key_id || !cfg.key_secret) return null;
    return new Razorpay({ key_id: cfg.key_id, key_secret: cfg.key_secret });
  } catch (e) {
    // If functions.config() throws, return null so handlers can reply gracefully.
    console.warn('Failed to read functions.config for razorpay:', e && e.message);
    return null;
  }
}

// --------------------------------------------------------------------------------
// FUNCTION 1: CREATE ORDER (Called by Frontend to initiate payment)
// --------------------------------------------------------------------------------
exports.createRazorpayOrder = functions.https.onRequest((req, res) => {
  return cors(req, res, async () => {
    if (req.method !== 'POST') {
      return res.status(405).send('Method Not Allowed');
    }
    
    const { amount, currency = 'INR' } = req.body;
    
    if (!amount || typeof amount !== 'number' || amount <= 0) {
      return res.status(400).json({ error: 'Invalid amount.' });
    }

    try {
      const razorpay = getRazorpayInstance();
      if (!razorpay) {
        console.error('Razorpay keys are not configured (createRazorpayOrder)');
        return res.status(500).json({ error: 'Razorpay keys not configured' });
      }

      const order = await razorpay.orders.create({
        amount: amount * 100, // amount in paise
        currency,
        receipt: `receipt_${Date.now()}`
      });
      return res.status(200).json(order);
    } catch (err) {
      console.error("Razorpay Order Creation Error:", err);
      return res.status(500).json({ error: 'Failed to create order on payment gateway.' });
    }
  });
});

// --------------------------------------------------------------------------------
// FUNCTION 2: VERIFY PAYMENT (Called by Frontend AFTER successful payment)
// --------------------------------------------------------------------------------
exports.verifyRazorpayPayment = functions.https.onRequest((req, res) => {
  return cors(req, res, async () => {
    if (req.method !== 'POST') {
      return res.status(405).send('Method Not Allowed');
    }

    // Data includes verification details + all order data sent from Checkout.jsx
    const { 
        orderId, paymentId, signature, 
        cartItems, total, shippingForm, userId, saveForFuture, paymentMode 
    } = req.body;
    
  // Get the SECRET key from the secure functions config (safely)
  const cfg = functions.config && functions.config().razorpay ? functions.config().razorpay : null;
  const key_secret = cfg ? cfg.key_secret : null;

  if (!orderId || !paymentId || !signature || !key_secret || !userId) {
        return res.status(400).json({ status: 'failure', message: 'Missing required details.' });
    }

    try {
        // Step 1: Signature Verification (CRITICAL SECURITY CHECK)
        const body = orderId + "|" + paymentId;
        const expectedSignature = crypto.createHmac('sha256', key_secret)
                                      .update(body.toString())
                                      .digest('hex');

        const isAuthentic = expectedSignature === signature;

        if (!isAuthentic) {
            return res.status(400).json({ status: 'failure', message: 'Payment verification failed (Signature Mismatch).' });
        }

        // Step 2: Fetch Payment Details from Razorpay to get payment method
        let paymentMethod = 'Online Payment';
        try {
          const auth = Buffer.from(`${functions.config().razorpay.key_id}:${key_secret}`).toString('base64');
          const paymentResponse = await axios.get(`https://api.razorpay.com/v1/payments/${paymentId}`, {
            headers: { Authorization: `Basic ${auth}` }
          });
          
          if (paymentResponse.data) {
            const method = paymentResponse.data.method;
            const vpa = paymentResponse.data.vpa;
            const email = paymentResponse.data.email;
            
            // Map Razorpay payment methods to user-friendly names
            if (method === 'upi') {
              paymentMethod = `UPI (${vpa || 'UPI Payment'})`;
            } else if (method === 'netbanking') {
              paymentMethod = 'NetBanking';
            } else if (method === 'card') {
              const cardType = paymentResponse.data.card_type || 'Card';
              paymentMethod = `${cardType.charAt(0).toUpperCase() + cardType.slice(1)} Card`;
            } else if (method === 'wallet') {
              const walletName = paymentResponse.data.wallet || 'Wallet';
              paymentMethod = `${walletName} Wallet`;
            } else if (method === 'emandate') {
              paymentMethod = 'E-Mandate';
            } else if (method === 'paylater') {
              paymentMethod = 'Buy Now Pay Later';
            } else if (method === 'bank_transfer') {
              paymentMethod = 'Bank Transfer';
            } else {
              // Fallback to the method name as-is
              paymentMethod = method.charAt(0).toUpperCase() + method.slice(1).replace(/_/g, ' ');
            }
            
            console.log('💳 Payment Method:', paymentMethod);
          }
        } catch (fetchErr) {
          console.warn('⚠️ Could not fetch payment method details, using default:', fetchErr.message);
        }

        // Step 3: Verification SUCCESS! Save Order to Firestore (using Admin SDK)
    await db.collection('orders').add({
            userId: userId,
            items: cartItems,
            date: admin.firestore.FieldValue.serverTimestamp(),
            total: total,
      // mark newly verified payments as 'In Process' so admin can manage fulfillment
      status: 'In Process',
            shipping: shippingForm,
            razorpayPaymentId: paymentId,
            razorpayOrderId: orderId,
            razorpaySignature: signature,
            paymentMode: paymentMethod // Use the fetched payment method
        });

        // Step 4: Decrement product stock for each ordered item (idempotent-safe per product)
        if (Array.isArray(cartItems) && cartItems.length) {
          console.log('🧾 Starting stock decrement for items:', cartItems.length);
          const results = await Promise.allSettled(
            cartItems.map(async (it) => {
              const pid = String(it.productId || it.id || '').trim();
              const qty = Number(it.quantity || it.qty || 1) || 1;
              if (!pid) {
                console.warn('⚠️ Skipping stock decrement, missing product id for item:', it);
                return;
              }
              const pref = db.collection('products').doc(pid);
              await db.runTransaction(async (t) => {
                const snap = await t.get(pref);
                if (!snap.exists) {
                  console.warn('⚠️ Product doc not found for stock decrement:', pid);
                  return;
                }
                const cur = Number(snap.data().stock || 0) || 0;
                const newVal = Math.max(0, cur - qty);
                t.update(pref, {
                  stock: newVal,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
              });
            })
          );
          const rejected = results.filter(r => r.status === 'rejected');
          if (rejected.length) {
            console.error('❌ Some stock decrements failed:', rejected.map(r => r.reason?.message || r.reason));
          } else {
            console.log('✅ Stock decremented for all items');
          }
        }
        
        // Save address for future
        if (saveForFuture) {
            await db.collection('users').doc(userId).set({ 
                address: shippingForm 
            }, { merge: true });
        }
    // All done
    return res.status(200).json({ status: 'success' });
  } catch (err) {
    console.error('Payment verification error:', err);
    return res.status(500).json({ status: 'failure', message: 'Internal server error.' });
  }
  });
});

// --------------------------------------------------------------------------------
// FUNCTION 3: CREATE STANDARD CHECKOUT PREFERENCE (proxy)
// Frontend should NOT call api.razorpay.com directly; this forwards the request
// server-side using the secret key stored in functions.config().razorpay
// --------------------------------------------------------------------------------
exports.createRazorpayPreference = functions.https.onRequest((req, res) => {
  // Ensure CORS headers are always present
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(204).send('');
  }
  cors(req, res, async () => {
    if (req.method !== 'POST') {
      return res.status(405).send('Method Not Allowed');
    }

    const key_id = functions.config().razorpay.key_id;
    const key_secret = functions.config().razorpay.key_secret;
    if (!key_id || !key_secret) {
      return res.status(500).json({ error: 'Razorpay keys not configured' });
    }

    try {
      const payload = req.body || {};
      // Build Basic Auth header
      const auth = Buffer.from(`${key_id}:${key_secret}`).toString('base64');

      // Call Razorpay Standard Checkout Preferences API
      const rr = await fetch('https://api.razorpay.com/v1/standard_checkout/preferences', {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const data = await rr.json().catch(() => ({}));
      if (!rr.ok) {
        return res.status(rr.status).json({ error: data });
      }

      return res.status(200).json(data);
    } catch (err) {
      console.error('Error forwarding preference to Razorpay:', err);
      return res.status(500).json({ error: 'internal_server_error' });
    }
  });
});

// ================================================================================
// SHIPROCKET INTEGRATION
// ================================================================================

// Firestore collection path for storing Shiprocket token
const SHIPROCKET_TOKEN_COLLECTION = 'apiTokens';
const SHIPROCKET_TOKEN_DOC = 'shiprocket';

// Token validity period (240 hours = 10 days)
const TOKEN_VALIDITY_HOURS = 240;
const TOKEN_REFRESH_THRESHOLD_HOURS = 230; // Refresh if less than 230 hours remaining

/**
 * Helper Function: Get valid Shiprocket Bearer Token
 * - Checks Firestore for existing token and expiration
 * - Returns cached token if valid
 * - Generates new token if expired/missing and updates Firestore
 */
async function getShiprocketToken() {
  try {
    // Step 1: Check Firestore for existing token
    const tokenDoc = await db.collection(SHIPROCKET_TOKEN_COLLECTION).doc(SHIPROCKET_TOKEN_DOC).get();
    
    if (tokenDoc.exists) {
      const data = tokenDoc.data();
      const { token, expiresAt } = data;
      
      // Check if token is still valid (not expired or near expiry)
      if (token && expiresAt && expiresAt.toMillis() > Date.now()) {
        const hoursRemaining = (expiresAt.toMillis() - Date.now()) / (1000 * 60 * 60);
        
        if (hoursRemaining > TOKEN_REFRESH_THRESHOLD_HOURS) {
          console.log(`Using cached Shiprocket token (valid for ${hoursRemaining.toFixed(1)} more hours)`);
          return token;
        }
      }
    }
    
    // Step 2: Token missing or expired - get new token from Shiprocket
    console.log('Fetching new Shiprocket token...');
    
    // Get credentials from Firebase config (set via CLI)
    const shiprocketConfig = functions.config().shiprocket || {
      email: process.env.SHIPROCKET_EMAIL,
      password: process.env.SHIPROCKET_PASSWORD,
    };

    if (!shiprocketConfig || !shiprocketConfig.email || !shiprocketConfig.password) {
      throw new Error('Shiprocket credentials not configured. Set firebase functions config or env SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD');
    }
    
    // Call Shiprocket Auth API
    const authResponse = await axios.post('https://apiv2.shiprocket.in/v1/external/auth/login', {
      email: shiprocketConfig.email,
      password: shiprocketConfig.password
    });
    
    if (!authResponse.data || !authResponse.data.token) {
      throw new Error('Failed to get token from Shiprocket API');
    }
    
    const newToken = authResponse.data.token;
    const expiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + (TOKEN_VALIDITY_HOURS * 60 * 60 * 1000));
    
    // Step 3: Update Firestore with new token and expiration
    await db.collection(SHIPROCKET_TOKEN_COLLECTION).doc(SHIPROCKET_TOKEN_DOC).set({
      token: newToken,
      expiresAt: expiresAt,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp()
    });
    
    console.log('New Shiprocket token stored successfully');
    return newToken;
    
  } catch (error) {
    console.error('Error getting Shiprocket token:', error.message);
    throw error;
  }
}

/**
 * Cloud Function: Create Shiprocket Order
 * - Callable function (requires Firebase Auth)
 * - Gets valid Bearer token via getShiprocketToken()
 * - Calls Shiprocket Order Creation API
 * - Returns order_id and shipment_id to client
 */
exports.createShiprocketOrder = functions.region('asia-south1').https.onCall(async (data, context) => {
  // Verify user is authenticated
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated to create orders');
  }
  
  try {
    // Step 1: Get valid Shiprocket token
    const token = await getShiprocketToken();
    
    // Step 2: Validate order data
      const incoming = data.orderData;
      if (!incoming || typeof incoming !== 'object') {
        throw new functions.https.HttpsError('invalid-argument', 'orderData is required');
      }

      // Server-side robust defaults (mirror frontend fallbacks)
      const DEFAULTS = {
        name: 'Customer',
        address: 'Sansad Marg',
        city: 'New Delhi',
        state: 'Delhi',
        pincode: '110001',
        country: 'India',
        email: 'no-reply@boldandbrew.in',
        phone: '9999999999',
        pickup_location: 'Primary'
      };

      const sanitize = (val, fallback) => {
        const v = (val === undefined || val === null ? '' : String(val)).trim();
        return v.length ? v : fallback;
      };

      // Extract and sanitize billing
      const billing_customer_name = sanitize(incoming.billing_customer_name, DEFAULTS.name);
      const billing_address       = sanitize(incoming.billing_address, DEFAULTS.address);
      const billing_address_2     = sanitize(incoming.billing_address_2, '');
      let billing_pincode         = sanitize(incoming.billing_pincode, DEFAULTS.pincode).replace(/\D/g,'');
      if (billing_pincode.length !== 6) billing_pincode = DEFAULTS.pincode;
      const billing_city          = sanitize(incoming.billing_city, DEFAULTS.city);
      const billing_state         = sanitize(incoming.billing_state, DEFAULTS.state);
      const billing_country       = sanitize(incoming.billing_country, DEFAULTS.country);
      const billing_email         = sanitize(incoming.billing_email, DEFAULTS.email);
      let billing_phone           = sanitize(incoming.billing_phone, DEFAULTS.phone).replace(/\D/g,'');
      if (billing_phone.length !== 10) billing_phone = DEFAULTS.phone;

      // Shipping (even if shipping_is_billing true ensure values present)
      const shipping_is_billing   = !!incoming.shipping_is_billing;
      const shipping_customer_name= sanitize(incoming.shipping_customer_name, billing_customer_name);
      const shipping_address      = sanitize(incoming.shipping_address, billing_address);
      const shipping_address_2    = sanitize(incoming.shipping_address_2, '');
      let shipping_pincode        = sanitize(incoming.shipping_pincode, billing_pincode).replace(/\D/g,'');
      if (shipping_pincode.length !== 6) shipping_pincode = billing_pincode;
      const shipping_city         = sanitize(incoming.shipping_city, billing_city);
      const shipping_state        = sanitize(incoming.shipping_state, billing_state);
      const shipping_country      = sanitize(incoming.shipping_country, billing_country);
      const shipping_email        = sanitize(incoming.shipping_email, billing_email);
      let shipping_phone          = sanitize(incoming.shipping_phone, billing_phone).replace(/\D/g,'');
      if (shipping_phone.length !== 10) shipping_phone = billing_phone;

      const pickup_location       = sanitize(incoming.pickup_location, DEFAULTS.pickup_location);
      const order_id              = sanitize(incoming.order_id, String(Date.now()));
      const order_date            = sanitize(incoming.order_date, new Date().toISOString().split('T')[0] + ' 12:00');
      const payment_method        = sanitize(incoming.payment_method, 'Prepaid');

      // Sanitize items
      const order_items = Array.isArray(incoming.order_items) ? incoming.order_items.map(it => {
        const name = sanitize(it.name, 'Product').substring(0,50);
        const sku  = sanitize(it.sku || it.id, 'SKU' + Date.now());
        const units = parseInt(it.units || it.quantity || 1, 10);
        let selling_price = it.selling_price;
        if (selling_price === undefined || selling_price === null || selling_price === '') selling_price = 0;
        selling_price = Math.round(parseFloat(selling_price) || 0);
        return {
          name,
          sku,
          units: units > 0 ? units : 1,
          selling_price,
          discount: sanitize(it.discount, ''),
          tax: sanitize(it.tax, ''),
          hsn: it.hsn || 446
        };
      }) : [];
      if (!order_items.length) {
        throw new functions.https.HttpsError('invalid-argument','order_items required');
      }

      const numeric = (val, fallback=0) => {
        if (val === undefined || val === null || val === '') return fallback;
        const n = parseFloat(val);
        return isNaN(n) ? fallback : n;
      };

      const length = numeric(incoming.length,15);
      const breadth= numeric(incoming.breadth,15);
      const height = numeric(incoming.height,15);
      const weight = numeric(incoming.weight,0.5);
      const sub_total = numeric(incoming.sub_total, order_items.reduce((s,i)=> s + i.selling_price * i.units,0));
      const shipping_charges = numeric(incoming.shipping_charges,0);
      const total_discount   = numeric(incoming.total_discount,0);

      const sanitizedOrder = {
        order_id,
        order_date,
        pickup_location,
        channel_id: sanitize(incoming.channel_id,'') ,
        comment: sanitize(incoming.comment,'Order from Bold & Brew'),
        billing_customer_name,
        billing_last_name: sanitize(incoming.billing_last_name,'') ,
        billing_address,
        billing_address_2,
        billing_city,
        billing_pincode,
        billing_state,
        billing_country,
        billing_email,
        billing_phone,
        shipping_is_billing,
        shipping_customer_name,
        shipping_last_name: sanitize(incoming.shipping_last_name,'') ,
        shipping_address,
        shipping_address_2,
        shipping_city,
        shipping_pincode,
        shipping_country,
        shipping_state,
        shipping_email,
        shipping_phone,
        order_items,
        payment_method,
        shipping_charges,
        giftwrap_charges: numeric(incoming.giftwrap_charges,0),
        transaction_charges: numeric(incoming.transaction_charges,0),
        total_discount,
        sub_total,
        length,
        breadth,
        height,
        weight
      };

      // Log original vs sanitized for diagnostics
      console.log('Original incoming payload (truncated):', JSON.stringify(incoming, null, 2).substring(0,2000));
      console.log('Sanitized payload sent to Shiprocket:', JSON.stringify(sanitizedOrder, null, 2));

      // Enforce configured pickup location from functions config if present
      try {
        const configuredPickup = functions.config && functions.config().shiprocket && functions.config().shiprocket.pickup_name
          ? String(functions.config().shiprocket.pickup_name).trim()
          : null;
        if (configuredPickup) {
          sanitizedOrder.pickup_location = configuredPickup;
          console.log('Overriding pickup_location with configured value:', configuredPickup);
        } else {
          console.warn('No configured shiprocket.pickup_name found; using provided pickup_location:', sanitizedOrder.pickup_location);
        }
      } catch (cfgErr) {
        console.warn('Failed to read configured pickup_name; proceeding with existing pickup_location. Error:', cfgErr.message);
      }

      // Server-side required field validation before calling Shiprocket
      const requiredBilling = [
        'billing_customer_name','billing_address','billing_city','billing_state','billing_pincode','billing_country','billing_email','billing_phone'
      ];
      const requiredShipping = [
        'shipping_customer_name','shipping_address','shipping_city','shipping_state','shipping_pincode','shipping_country','shipping_email','shipping_phone'
      ];
      const missing = [];
      [...requiredBilling, ...requiredShipping, 'pickup_location','order_id','order_date'].forEach(f => {
        const val = sanitizedOrder[f];
        if (val === undefined || val === null || String(val).trim() === '') missing.push(f);
      });
      if (!sanitizedOrder.order_items || !sanitizedOrder.order_items.length) {
        missing.push('order_items');
      }
      if (missing.length) {
        console.error('Blocking Shiprocket call due to missing sanitized fields:', missing);
        throw new functions.https.HttpsError('invalid-argument', 'Missing required address fields', { missing });
      }

      const orderData = sanitizedOrder;
    
    // Step 3: Call Shiprocket Order Creation API
    const response = await axios.post(
      'https://apiv2.shiprocket.in/v1/external/orders/create/adhoc',
      orderData,
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );
    
    // Step 4: Return Shiprocket response to client
    console.log('Shiprocket order created successfully:', response.data);
    return {
      success: true,
      data: response.data
    };
    
  } catch (error) {
    // Log detailed error information
    console.error('Shiprocket order creation error:', {
      message: error.message,
      response: error.response?.data,
      status: error.response?.status,
      statusText: error.response?.statusText
    });
    
    // Return detailed error to client
    const errorMessage = error.response?.data?.message || error.message || 'Failed to create Shiprocket order';
    throw new functions.https.HttpsError(
      'internal',
      errorMessage,
      { 
        details: error.response?.data,
        status: error.response?.status
      }
    );
  }
});

/**
 * Cloud Function: List Shiprocket Pickup Addresses
 * - Callable (requires auth)
 * - Returns array of configured pickup addresses (name, id, address, pincode, etc.)
 * - Helps determine the exact pickup name or ID to use in order creation.
 */
exports.listPickupAddresses = functions.region('asia-south1').https.onCall(async (data, context) => {
  if (!context.auth) return { success: false, message: 'Auth required.' };
  try {
    const token = await getShiprocketToken();
    if (!token) return { success: false, message: 'Shiprocket token error.' };
    const url = 'https://apiv2.shiprocket.in/v1/external/settings/company/addresses/pickup';
    const headers = { Authorization: `Bearer ${token}` };
    const response = await axios.get(url, { headers });
    const addresses = response.data?.data || [];
    const allowedPickups = ['Home'];
    const filtered = addresses.filter(a => allowedPickups.includes(a.name));
    const configuredPickup = filtered.length ? filtered[0].name : (addresses[0]?.name || 'Home');
    return { success: true, addresses: filtered.length ? filtered : addresses, configuredPickup };
  } catch (err) {
    return { success: false, message: err.response?.data?.message || err.message || 'Failed to retrieve pickup addresses.' };
  }
});
// --- Create Shiprocket Order (Callable) ---
exports.createShiprocketOrder = functions.region('asia-south1').https.onCall(async (data, context) => {
  if (!context.auth) return { success: false, message: 'Auth required.' };
  const order = data.orderData || {};
  const requiredFields = [
    'order_id', 'order_date', 'pickup_location',
    'billing_customer_name', 'billing_address', 'billing_city', 'billing_pincode',
    'billing_state', 'billing_country', 'billing_email', 'billing_phone',
    'order_items', 'payment_method', 'sub_total'
  ];
  for (const field of requiredFields) {
    if (!order[field] || (Array.isArray(order[field]) && !order[field].length)) {
      return { success: false, message: `Missing required field: ${field}` };
    }
  }
  for (const item of order.order_items) {
    if (!item.name || !item.sku || !item.units || !item.selling_price) {
      return { success: false, message: 'Each order item must have name, sku, units, selling_price' };
    }
  }
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(order.order_date)) {
    return { success: false, message: 'order_date must be in YYYY-MM-DD HH:MM format' };
  }
  const allowedPickups = ['Home'];
  if (!allowedPickups.includes(order.pickup_location)) {
    return { success: false, message: 'pickup_location must be a known nickname (e.g. "Home")' };
  }
  const payload = {
    order_id: order.order_id,
    order_date: order.order_date,
    pickup_location: order.pickup_location,
    channel_id: order.channel_id || '',
    comment: order.comment || 'Order from Bold & Brew',
    billing_customer_name: order.billing_customer_name,
    billing_last_name: order.billing_last_name || '',
    billing_address: order.billing_address,
    billing_address_2: order.billing_address_2 || '',
    billing_city: order.billing_city,
    billing_pincode: order.billing_pincode,
    billing_state: order.billing_state,
    billing_country: order.billing_country,
    billing_email: order.billing_email,
    billing_phone: order.billing_phone,
    shipping_is_billing: order.shipping_is_billing !== false,
    shipping_customer_name: order.shipping_customer_name || order.billing_customer_name,
    shipping_last_name: order.shipping_last_name || '',
    shipping_address: order.shipping_address || order.billing_address,
    shipping_address_2: order.shipping_address_2 || '',
    shipping_city: order.shipping_city || order.billing_city,
    shipping_pincode: order.shipping_pincode || order.billing_pincode,
    shipping_country: order.shipping_country || order.billing_country,
    shipping_state: order.shipping_state || order.billing_state,
    shipping_email: order.shipping_email || order.billing_email,
    shipping_phone: order.shipping_phone || order.billing_phone,
    order_items: order.order_items.map(item => ({
      name: item.name,
      sku: item.sku,
      units: item.units,
      selling_price: item.selling_price,
      discount: item.discount || 0,
      tax: item.tax || 0,
      hsn: item.hsn || 0
    })),
    payment_method: order.payment_method,
    shipping_charges: order.shipping_charges || 0,
    giftwrap_charges: order.giftwrap_charges || 0,
    transaction_charges: order.transaction_charges || 0,
    total_discount: order.total_discount || 0,
    sub_total: order.sub_total,
    length: order.length || 15,
    breadth: order.breadth || 15,
    height: order.height || 15,
    weight: order.weight || 0.5
  };
  try {
    const token = await getShiprocketToken();
    if (!token) return { success: false, message: 'Shiprocket token error.' };
    const response = await axios.post(
      'https://apiv2.shiprocket.in/v1/external/orders/create/adhoc',
      payload,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const sr = response.data;
    return {
      success: true,
      order_id: sr.order_id,
      shipment_id: sr.shipment_id,
      status: sr.status,
      ...sr
    };
  } catch (err) {
    const sr = err.response?.data || {};
    return {
      success: false,
      message: sr.message || err.message || 'Failed to create Shiprocket order',
      ...sr
    };
  }
});

/**
 * Cloud Function: Get Shipment Rates (Serviceability)
 * - Callable (requires auth)
 * - Accepts either shipment_id OR destination pincode + weight
 * - Returns list of available courier companies with rates
 */
exports.getShipmentRates = functions.region('asia-south1').https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Auth required.');
  }
  try {
    const token = await getShiprocketToken();
    const weight = parseFloat(data.weight || 0.5) || 0.5;
    const deliveryPincode = String(data.delivery_pincode || data.pincode || '').trim();
    const pickupPincode = String(data.pickup_pincode || '110019'); // default to your verified pickup
    const cod = data.cod ? 1 : 0;
    if (!deliveryPincode || deliveryPincode.length !== 6) {
      throw new functions.https.HttpsError('invalid-argument', 'Valid delivery_pincode (6 digits) is required');
    }
    const url = `https://apiv2.shiprocket.in/v1/external/courier/serviceability/?pickup_postcode=${pickupPincode}&delivery_postcode=${deliveryPincode}&weight=${weight}&cod=${cod}`;
    const resp = await axios.get(url, {
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
    });
    const availableCourier = resp.data?.data?.available_courier_companies || [];
    return { success: true, pickup_postcode: pickupPincode, delivery_postcode: deliveryPincode, weight, cod, couriers: availableCourier };
  } catch (error) {
    console.error('Rate serviceability error:', error.response?.data || error.message);
    throw new functions.https.HttpsError('internal', 'Failed to fetch rates', error.response?.data || { message: error.message });
  }
});

/**
 * Cloud Function: Assign AWB (Courier selection)
 * - Callable (requires auth)
 * - Requires shipment_id + courier_id (from getShipmentRates response)
 * - Returns assignment status
 */
exports.assignAWB = functions.region('asia-south1').https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Auth required.');
  }
  const shipmentId = data.shipment_id || data.shipmentId;
  const courierId = data.courier_id || data.courierId;
  if (!shipmentId || !courierId) {
    throw new functions.https.HttpsError('invalid-argument', 'shipment_id and courier_id are required');
  }
  try {
    const token = await getShiprocketToken();
    const resp = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/assign/awb', {
      shipment_id: shipmentId,
      courier_id: courierId
    }, {
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
    });
    return { success: true, data: resp.data };
  } catch (error) {
    console.error('AWB assignment error:', error.response?.data || error.message);
    throw new functions.https.HttpsError('internal', 'Failed to assign AWB', error.response?.data || { message: error.message });
  }
});

// ================================================================================
// FUNCTION: SEND ORDER CONFIRMATION EMAIL
// ================================================================================
/**
 * Cloud Function: Send Order Confirmation Email
 * - Triggered by Firestore onWrite on 'orders' collection
 * - Automatically sends email when new order is created
 * - Fetches order details and product information from Firestore
 * - Sends beautifully formatted HTML email with product images
 */
exports.sendOrderConfirmationEmail = functions.firestore
  .document('orders/{orderId}')
  .onCreate(async (snap, context) => {
    try {
      const orderData = snap.data();
      const orderId = snap.id;

      console.log('📧 Processing order for email:', orderId);

      // Extract email from order
      const customerEmail = orderData?.shipping?.email || orderData?.email;
      if (!customerEmail) {
        console.warn('⚠️ No customer email found for order:', orderId);
        return;
      }

      // Only send if payment is verified (razorpayPaymentId indicates successful payment)
      const isPaymentVerified = orderData.razorpayPaymentId || orderData.paymentId;
      if (!isPaymentVerified) {
        console.log('⏳ Payment not yet verified for order:', orderId, 'Status:', orderData.status);
        return;
      }

      const customerName = orderData?.shipping?.fullName || orderData?.shipping?.name || 'Customer';
      const shippingAddress = orderData?.shipping?.address || 'Address not provided';
      const totalAmount = orderData.total || 0;
      const shippingCost = orderData.shippingCost || 0;
      const orderDate = orderData.date ? new Date(orderData.date).toLocaleDateString('en-IN') : new Date().toLocaleDateString('en-IN');
      
      // Payment status is always 'Successful' when email is sent (because razorpayPaymentId exists)
      const paymentStatus = 'Successful';
      
      // Determine payment mode
      let paymentMode = 'Razorpay';
      if (orderData.paymentMode) {
        paymentMode = orderData.paymentMode;
      } else if (orderData.paymentMethod) {
        paymentMode = orderData.paymentMethod;
      }

      // Fetch product details for each item in the order
      const items = orderData.items || [];
      console.log('📧 Order items:', items);
      
      const orderItems = await Promise.all(
        items.map(async (item) => {
          try {
            // Item should already have all details from cart
            // Try multiple image field names
            const imageUrl = item.productImage || item.mainImage || item.image || item.imageUrl || null;
            return {
              name: item.name || item.productName || item.title || 'Product',
              quantity: item.quantity || item.qty || 1,
              price: item.price || item.unitPrice || 0,
              image: imageUrl
            };
          } catch (err) {
            console.error('Error processing item:', item, err);
            return {
              name: item.name || item.productName || 'Product',
              quantity: item.quantity || item.qty || 1,
              price: item.price || item.unitPrice || 0,
              image: item.productImage || item.mainImage || item.image || null
            };
          }
        })
      );

      console.log('📧 Processed order items for email:', orderItems);

      // Build HTML email
      const htmlEmail = buildOrderConfirmationEmailHTML({
        orderItems,
        orderDate,
        orderId,
        customerName,
        customerEmail,
        shippingAddress,
        paymentStatus,
        paymentMode,
        shippingCost,
        totalAmount
      });

      // Send email using Gmail
      await sendEmailViaGmail(
        customerEmail,
        customerName,
        `Order Confirmation - Order #${orderId}`,
        htmlEmail
      );

      console.log('✅ Order confirmation email sent to:', customerEmail);
    } catch (error) {
      console.error('❌ Error sending order confirmation email:', error);
    }
  });

/**
 * Build beautiful HTML email with order details and product images
 */
function buildOrderConfirmationEmailHTML(data) {
  const {
    orderItems,
    orderDate,
    orderId,
    customerName,
    customerEmail,
    shippingAddress,
    paymentStatus,
    paymentMode,
    shippingCost,
    totalAmount
  } = data;

  const itemsHtml = orderItems
    .map(
      (item) => `
    <tr style="border-bottom: 1px solid #e0d6cd;">
      <td style="padding: 12px 8px; width: 70px;">
        ${
          item.image
            ? `<img src="${item.image}" alt="${item.name}" style="width: 60px; height: 60px; object-fit: cover; border-radius: 4px; border: 1px solid #e0d6cd;">`
            : '<div style="width: 60px; height: 60px; background: #f0f0f0; border-radius: 4px; display: flex; align-items: center; justify-content: center; font-size: 11px; color: #999;">No Image</div>'
        }
      </td>
      <td style="padding: 12px 8px;">
        <div style="font-weight: 600; color: #3e2723; font-size: 13px;">${item.name}</div>
        <div style="font-size: 12px; color: #7a6a5f; margin-top: 4px;">Qty: ${item.quantity}</div>
      </td>
      <td style="padding: 12px 8px; text-align: right; font-weight: 600; color: #3e2723; font-size: 13px;">₹${parseFloat(item.price).toFixed(2)}</td>
    </tr>
  `
    )
    .join('');

  const statusColor = '#4CAF50'; // Always green since email only sends on successful payment
  const statusText = '✅ Successful';

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body {
      font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;
      background-color: #f8f6f4;
      margin: 0;
      padding: 0;
    }
    .container {
      max-width: 640px;
      margin: 20px auto;
      background: #fff;
      border-radius: 8px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
      overflow: hidden;
    }
    .header {
      background: linear-gradient(135deg, #3e2723 0%, #5d4037 100%);
      color: #ffffff;
      padding: 24px;
      text-align: center;
    }
    .header h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 700;
      color: #ffffff;
    }
    .header p {
      margin: 8px 0 0 0;
      font-size: 13px;
      opacity: 1;
      color: #ffffff;
    }
    .content {
      padding: 24px;
    }
    .order-summary {
      background: #f8f6f4;
      padding: 16px;
      border-radius: 6px;
      border-left: 4px solid #bf360c;
      margin-bottom: 24px;
      display: grid;
      grid-template-columns: 1fr 1fr 1fr 1fr;
      gap: 12px;
    }
    .summary-item label {
      font-size: 11px;
      color: #7a6a5f;
      text-transform: uppercase;
      font-weight: 600;
      margin-bottom: 4px;
      display: block;
    }
    .summary-item value {
      font-size: 16px;
      color: #3e2723;
      font-weight: 700;
      display: block;
    }
    .section {
      margin-bottom: 24px;
    }
    .section h3 {
      margin: 0 0 12px 0;
      color: #3e2723;
      font-size: 14px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .info-box {
      background: #faf7f5;
      padding: 12px;
      border-radius: 6px;
      margin-bottom: 12px;
    }
    .info-row {
      margin-bottom: 8px;
      font-size: 13px;
    }
    .info-row label {
      font-weight: 600;
      color: #7a6a5f;
      font-size: 11px;
      display: block;
      margin-bottom: 2px;
    }
    .info-row value {
      color: #3e2723;
      display: block;
    }
    .address {
      white-space: pre-wrap;
      word-wrap: break-word;
      color: #6b5a4a;
      line-height: 1.6;
    }
    .items-table {
      width: 100%;
      border-collapse: collapse;
      border: 1px solid #e0d6cd;
      border-radius: 6px;
      overflow: hidden;
    }
    .items-table td {
      padding: 12px 8px;
    }
    .totals {
      margin-top: 20px;
      padding-top: 16px;
      border-top: 2px solid #e0d6cd;
    }
    .total-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      font-size: 13px;
    }
    .total-row.final {
      padding: 12px 0;
      border-top: 2px solid #e0d6cd;
      font-size: 16px;
      font-weight: 700;
    }
    .total-row label {
      color: #7a6a5f;
    }
    .total-row.final label {
      color: #3e2723;
    }
    .total-row value {
      font-weight: 600;
      color: #3e2723;
    }
    .total-row.final value {
      color: #bf360c;
      font-size: 18px;
    }
    .footer {
      background: #f8f6f4;
      padding: 16px 24px;
      border-top: 1px solid #e0d6cd;
      text-align: center;
      font-size: 11px;
      color: #8b7a6d;
    }
    .support {
      background: #fff3e0;
      border: 1px solid #ffe0b2;
      border-radius: 6px;
      padding: 16px;
      margin: 24px 0;
      font-size: 12px;
      color: #e65100;
      line-height: 1.6;
    }
    .support strong {
      display: block;
      margin-bottom: 8px;
    }
    .success {
      background: #e8f5e9;
      border: 1px solid #a5d6a7;
      border-radius: 6px;
      padding: 16px;
      margin-bottom: 24px;
      font-size: 12px;
      color: #2e7d32;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>✅ Order Confirmed!</h1>
      <p>Thank you for your purchase at Bold & Brew</p>
    </div>

    <div class="content">
      <!-- Success Message -->
      <div class="success">
        Your order has been successfully placed and payment received. We'll process it right away!
      </div>

      <!-- Order Summary -->
      <div class="order-summary">
        <div class="summary-item">
          <label>Order ID</label>
          <value>${orderId}</value>
        </div>
        <div class="summary-item">
          <label>Payment Mode</label>
          <value>${paymentMode}</value>
        </div>
        <div class="summary-item">
          <label>Payment Status</label>
          <value style="color: ${statusColor};">${statusText}</value>
        </div>
        <div class="summary-item">
          <label>Order Date</label>
          <value>${orderDate}</value>
        </div>
      </div>

      <!-- Customer Information -->
      <div class="section">
        <h3>Customer Information</h3>
        <div class="info-box">
          <div class="info-row">
            <label>Name</label>
            <value>${customerName}</value>
          </div>
          <div class="info-row">
            <label>Email</label>
            <value><a href="mailto:${customerEmail}" style="color: #bf360c; text-decoration: none;">${customerEmail}</a></value>
          </div>
        </div>
      </div>

      <!-- Delivery Address -->
      <div class="section">
        <h3>Delivery Address</h3>
        <div class="info-box" style="border-left: 3px solid #bf360c;">
          <div class="address">${shippingAddress}</div>
        </div>
      </div>

      <!-- Order Items -->
      <div class="section">
        <h3>Order Items</h3>
        <table class="items-table">
          <tbody>
            ${itemsHtml}
          </tbody>
        </table>
      </div>

      <!-- Totals -->
      <div class="totals">
        <div class="total-row">
          <label>Shipping Cost:</label>
          <value>₹${parseFloat(shippingCost).toFixed(2)}</value>
        </div>
        <div class="total-row final">
          <label>Total Amount:</label>
          <value>₹${parseFloat(totalAmount).toFixed(2)}</value>
        </div>
      </div>

      <!-- Support -->
      <div class="support">
        <strong>Need Help?</strong>
        If you have any questions about your order, please reply to this email or contact us at boldandbrew@gmail.com
      </div>
    </div>

    <div class="footer">
      <p>Bold & Brew Coffee - Premium Instant Coffee</p>
      <p style="margin: 4px 0 0 0; opacity: 0.7;">This is an automated email. Please do not reply with attachments.</p>
    </div>
  </div>
</body>
</html>
  `;
}

/**
 * Send email via Gmail using Nodemailer
 * Gmail credentials should be stored in Firebase environment variables
 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function buildPasswordResetHTML(email, resetUrl) {
  const safeEmail = escapeHtml(email);
  const safeUrl = escapeHtml(resetUrl);

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>Reset Your Password</title>
    <style>
        /* Reset styles to ensure consistency across clients */
        body, table, td, a { text-size-adjust: 100%; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
        table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
        img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
        table { border-collapse: collapse !important; }
        body { height: 100% !important; margin: 0 !important; padding: 0 !important; width: 100% !important; background-color: #f4f6f8; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; }

        /* Mobile responsive adjustments */
        @media screen and (max-width: 600px) {
            .email-container { width: 100% !important; padding: 10px !important; }
            .fluid { max-width: 100% !important; height: auto !important; }
            .button-wrapper { width: 100% !important; text-align: center !important; }
            .button { display: block !important; padding: 15px !important; }
        }
    </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f4f6f8;">

    <!-- Center wrapper -->
    <table border="0" cellpadding="0" cellspacing="0" width="100%" style="table-layout: fixed; background-color: #f4f6f8;">
        <tr>
            <td align="center" style="padding: 40px 10px;">
                
                <!-- Email Box -->
                <table border="0" cellpadding="0" cellspacing="0" width="600" class="email-container" style="max-width: 600px; width: 100%; background-color: #ffffff; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.05); overflow: hidden;">
                    
                    <!-- Header / Logo Area -->
                    <tr>
                        <td align="center" style="padding: 40px 20px 20px 20px; background-color: #ffffff;">
                            <img src="https://ik.imagekit.io/3xnjrgh8n/5uO9QxtwQIG4LvLM5Kpt3w%20(1)%20(1)%20(1).jpg?updatedAt=1765119379797" alt="Brand Logo" width="160" style="display: block; width: 160px; max-width: 100%; min-height: 40px; border: 0;">
                        </td>
                    </tr>
                    
                    <!-- Content Body -->
                    <tr>
                        <td style="padding: 20px 40px 40px 40px; color: #333333; font-size: 16px; line-height: 1.6;">
                            <h2 style="margin-top: 0; color: #111111; font-size: 24px; font-weight: 700; text-align: center;">Password Reset Request</h2>
                            
                            <p style="margin-top: 20px;">Hello,</p>
                            <p>We received a request to reset the password for your account associated with <strong style="color: #0052cc;">${safeEmail}</strong>. If you made this request, please click the button below to secure your account and set a new password:</p>
                            
                            <!-- Action Button -->
                            <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-top: 30px; margin-bottom: 30px;">
                                <tr>
                                    <td align="center">
                                        <table border="0" cellpadding="0" cellspacing="0" class="button-wrapper">
                                            <tr>
                                                <td align="center" style="background-color: #0052cc; border-radius: 4px;">
                                                    <a href="${safeUrl}" target="_blank" class="button" style="display: inline-block; padding: 14px 30px; font-size: 16px; font-weight: bold; color: #ffffff; text-decoration: none; border-radius: 4px; background-color: #0052cc; border: 1px solid #0052cc;">Reset Password</a>
                                                </td>
                                            </tr>
                                        </table>
                                    </td>
                                </tr>
                            </table>
                            
                            <p style="font-size: 14px; color: #666666;">This password reset link is valid for the next 60 minutes. If you did not request this change, you can safely ignore this email—your password will remain unchanged.</p>
                            
                            <hr style="border: 0; border-top: 1px solid #eef2f5; margin: 30px 0;">
                            
                            <!-- Fallback Link -->
                            <p style="font-size: 12px; color: #999999; word-break: break-all;">If you are having trouble clicking the button, copy and paste the URL below into your web browser:<br>
                            <a href="${safeUrl}" target="_blank" style="color: #0052cc; text-decoration: underline;">${safeUrl}</a></p>
                        </td>
                    </tr>
                    
                    <!-- Footer -->
                    <tr>
                        <td align="center" style="padding: 30px 40px; background-color: #fafbfc; color: #999999; font-size: 12px; line-height: 1.5; border-top: 1px solid #eef2f5;">
                            <p style="margin: 0 0 10px 0;">You are receiving this email because a password reset was triggered for your account.</p>
                            <p style="margin: 0;">&copy; 2026 Bold & Brew Coffee. All rights reserved.</p>
                        </td>
                    </tr>
                    
                </table>
                <!-- /Email Box -->

            </td>
        </tr>
    </table>

</body>
</html>`;
}

async function sendEmailViaGmail(toEmail, toName, subject, htmlBody) {
  try {
    const cfg = functions.config && functions.config().gmail ? functions.config().gmail : null;

    if (!cfg || !cfg.email || !cfg.password) {
      throw new Error('Gmail credentials are not configured for sending email. Set gmail.email and gmail.password in Firebase functions config.');
    }

    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: cfg.email,
        pass: cfg.password
      }
    });

    const mailOptions = {
      from: `Bold & Brew <${cfg.email}>`,
      to: toEmail,
      replyTo: 'boldandbrew@gmail.com',
      subject: subject,
      html: htmlBody
    };

    const info = await transporter.sendMail(mailOptions);
    console.log('✅ Email sent successfully:', info.response);
    return info;
  } catch (error) {
    console.error('❌ Error sending email:', error);
    throw error;
  }
}

// REMOVE diagnostic listPickupAddresses (no longer needed)
// (Leaving existing export commented for clarity; will not be deployed.)

exports.sendPasswordResetEmail = functions.https.onRequest((req, res) => {
  return cors(req, res, async () => {
    if (req.method === 'OPTIONS') {
      return res.status(204).send('');
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const email = req.body?.email?.trim();
    if (!email) {
      return res.status(400).json({ error: 'Email is required.' });
    }

    try {
      const appConfig = functions.config && functions.config().app ? functions.config().app : {};
      const continueUrl = appConfig.password_reset_continue_url
        || process.env.PASSWORD_RESET_CONTINUE_URL
        || 'https://boldandbrew.com/#/login';
      const actionCodeSettings = {
        url: continueUrl,
        handleCodeInApp: false
      };

      const resetUrl = await admin.auth().generatePasswordResetLink(email, actionCodeSettings);
      const htmlBody = buildPasswordResetHTML(email, resetUrl);
      await sendEmailViaGmail(email, email, 'Reset Your Bold & Brew Password', htmlBody);

      return res.status(200).json({ success: true, message: 'Password reset email has been sent.' });
    } catch (err) {
      console.error('Password reset email error:', err);
      const errorMessage = err.code === 'auth/user-not-found'
        ? 'No account was found for this email address.'
        : err.message || 'Failed to send password reset email.';
      return res.status(500).json({ error: errorMessage });
    }
  });
});

// ================================================================================
// FUNCTION: SEND NEWSLETTER WELCOME EMAIL
// ================================================================================
exports.sendNewsletterWelcomeEmail = functions.firestore
  .document('newsletter_subscribers/{subscriberId}')
  .onCreate(async (snap, context) => {
    try {
      const data = snap.data();
      const customerEmail = data.email;
      
      if (!customerEmail) {
        console.warn('⚠️ No email found for newsletter subscription:', snap.id);
        return;
      }

      console.log('📧 Processing newsletter welcome email for:', customerEmail);

      const htmlEmail = `
<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="x-apple-disable-message-reformatting">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>Welcome to Bold & Brew!</title>
  <style>
    /* Reset & Base Styles */
    html, body { margin: 0 auto !important; padding: 0 !important; height: 100% !important; width: 100% !important; background-color: #FDFBF7; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
    * { -ms-text-size-adjust: 100%; -webkit-text-size-adjust: 100%; }
    div[style*="margin: 16px 0"] { margin: 0 !important; }
    table, td { mso-table-lspace: 0pt !important; mso-table-rspace: 0pt !important; }
    table { border-spacing: 0 !important; border-collapse: collapse !important; table-layout: fixed !important; margin: 0 auto !important; }
    img { -ms-interpolation-mode: bicubic; display: block; border: 0; max-width: 100%; height: auto; }
    a { text-decoration: none; color: #4A2C11; }
    
    /* Hover Effects for Modern Clients */
    .btn-cta:hover { background-color: #331E0B !important; transform: translateY(-2px); box-shadow: 0 4px 10px rgba(0,0,0,0.15); }
    .product-card:hover { transform: translateY(-4px); box-shadow: 0 6px 15px rgba(74,44,17,0.1) !important; }

    /* Responsive Queries */
    @media screen and (max-width: 600px) {
      .email-container { width: 100% !important; margin: auto !important; }
      .stack-column { display: block !important; width: 100% !important; max-width: 100% !important; direction: ltr !important; padding-left: 0 !important; padding-right: 0 !important; margin-bottom: 20px; }
      .hero-title { font-size: 28px !important; line-height: 36px !important; }
      .section-padding { padding: 30px 20px !important; }
      .product-padding { padding: 15px !important; }
      .logo-img { max-width: 95px !important; }
      .header-bg { padding: 30px 15px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0 !important; mso-line-height-rule: exactly; background-color: #FDFBF7;">
  <center style="width: 100%; background-color: #FDFBF7;">
    
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="600" class="email-container" style="margin: 0 auto; background-color: #ffffff; box-shadow: 0 4px 20px rgba(74,44,17,0.05);">
      
      <tr>
        <td align="center" class="header-bg" background="https://ik.imagekit.io/3xnjrgh8n/banner/Gemini_Generated_Image_lj9ewflj9ewflj9e.png?updatedAt=1779301409094" style="background-image: url('https://ik.imagekit.io/3xnjrgh8n/banner/Gemini_Generated_Image_lj9ewflj9ewflj9e.png?updatedAt=1779301409094'); background-size: cover; background-position: center center; padding: 45px 20px;">
          <div>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
              <tr>
                <td align="center">
                  <a href="https://boldandbrew.com/#/" target="_blank" style="display: inline-block;">
                    <img src="https://ik.imagekit.io/3xnjrgh8n/5uO9QxtwQIG4LvLM5Kpt3w%20(1)%20(1)%20(1).jpg?updatedAt=1765119379797" alt="Bold & Brew Logo" width="110" class="logo-img" style="width: 100%; max-width: 110px; height: auto; display: block; border: 0; box-shadow: 0 4px 12px rgba(0,0,0,0.15); border-radius: 4px;">
                  </a>
                </td>
              </tr>
            </table>
          </div>
          </td>
      </tr>

      <tr>
        <td align="center" style="background-color: #2D1A0C; padding: 50px 40px;" class="section-padding">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
            <tr>
              <td align="center">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-bottom: 15px;">
                  <tr>
                    <td style="background-color: rgba(212,175,55,0.15); border: 1px solid #D4AF37; padding: 6px 16px; border-radius: 20px; color: #D4AF37; font-size: 12px; font-weight: bold; letter-spacing: 1.5px; text-transform: uppercase;">
                      Welcome To The Club
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td align="center" class="hero-title" style="color: #ffffff; font-family: 'Georgia', serif; font-size: 36px; line-height: 44px; font-weight: 900; padding-bottom: 15px;">
                Thanks for Subscribing!
              </td>
            </tr>
            <tr>
              <td align="center" style="color: #E2D7CD; font-size: 16px; line-height: 24px; padding-bottom: 30px; max-width: 480px;">
                You are now on the VIP list. Get ready for exclusive first-access to premium launches, brewing secrets, and members-only offers delivered straight to your inbox.
              </td>
            </tr>
            <tr>
              <td align="center">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin: auto;">
                  <tr>
                    <td style="border-radius: 4px; background-color: #D4AF37; text-align: center;">
                      <a href="https://boldandbrew.com/#/" target="_blank" class="btn-cta" style="background-color: #D4AF37; border: 1px solid #D4AF37; font-family: sans-serif; font-size: 15px; line-height: 15px; text-decoration: none; padding: 15px 35px; color: #1A0F05; font-weight: bold; display: block; border-radius: 4px; letter-spacing: 1px; transition: all 0.3s ease;">
                        EXPLORE THE STORE
                      </a>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>

      <tr>
        <td style="background-color: #F5EFEB; padding: 20px; border-bottom: 1px solid #EAE1D9;">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
            <tr>
              <td align="center" style="font-size: 13px; color: #4A2C11; font-weight: bold; letter-spacing: 0.5px;">
                ✨ Free Shipping on All Orders &nbsp;|&nbsp; ☕ Freshly Roasted 
              </td>
            </tr>
          </table>
        </td>
      </tr>

      <tr>
        <td align="center" style="padding: 45px 40px 20px 40px;" class="section-padding">
          <h2 style="margin: 0; font-family: 'Georgia', serif; font-size: 24px; color: #2D1A0C; font-weight: bold; letter-spacing: 1px;">Our Current Bestsellers</h2>
          <div style="height: 2px; width: 50px; background-color: #D4AF37; margin: 12px auto 0 auto;"></div>
        </td>
      </tr>

      <tr>
        <td style="padding: 0 30px 40px 30px;" class="section-padding">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="48%" align="left" class="stack-column" style="border: 1px solid #EAE1D9; border-radius: 8px; background-color: #ffffff; transition: all 0.3s ease; box-shadow: 0 2px 5px rgba(0,0,0,0.02);" class="product-card">
            <tr>
              <td style="padding: 20px;" class="product-padding">
                <a href="https://boldandbrew.com/#/product/9qNXmyBIIF3rFvLGxsRp" target="_blank" style="display: block;">
                  <img src="https://ik.imagekit.io/3xnjrgh8n/71G2SxNrjfL._SL1500_.jpg?updatedAt=1768044079218" alt="Bold & Brew Pure Instant Coffee" width="220" style="width: 100%; max-width: 220px; height: auto; margin: 0 auto 15px auto; border-radius: 4px;">
                </a>
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                  <tr>
                    <td align="center" style="min-height: 44px; padding-bottom: 8px;">
                      <h3 style="margin: 0; font-size: 15px; line-height: 20px; color: #2D1A0C; font-weight: bold; font-family: sans-serif;">
                        Bold & Brew Pure Instant Coffee
                      </h3>
                    </td>
                  </tr>
                  <tr>
                    <td align="center" style="padding-bottom: 15px;">
                      <span style="font-size: 13px; color: #7A6655; text-transform: uppercase; letter-spacing: 1px; font-weight: bold;">100% Pure Coffee</span>
                    </td>
                  </tr>
                  <tr>
                    <td align="center">
                      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                        <tr>
                          <td style="border-radius: 4px; background-color: #2D1A0C; text-align: center;">
                            <a href="https://boldandbrew.com/#/product/9qNXmyBIIF3rFvLGxsRp" target="_blank" style="background-color: #2D1A0C; border: 1px solid #2D1A0C; font-family: sans-serif; font-size: 13px; line-height: 13px; text-decoration: none; padding: 12px 10px; color: #ffffff; font-weight: bold; display: block; border-radius: 4px; letter-spacing: 0.5px;">
                              Buy Now
                            </a>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
          
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="48%" align="right" class="stack-column" style="border: 1px solid #EAE1D9; border-radius: 8px; background-color: #ffffff; transition: all 0.3s ease; box-shadow: 0 2px 5px rgba(0,0,0,0.02);" class="product-card">
            <tr>
              <td style="padding: 20px;" class="product-padding">
                <a href="https://boldandbrew.com/#/product/FwLQDmCKjzHz13A71sHJ" target="_blank" style="display: block;">
                  <img src="https://ik.imagekit.io/3xnjrgh8n/71e+4nQQooL._SL1500_.jpg?updatedAt=1768044079103" alt="Bold & Brew Strong Instant Coffee" width="220" style="width: 100%; max-width: 220px; height: auto; margin: 0 auto 15px auto; border-radius: 4px;">
                </a>
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                  <tr>
                    <td align="center" style="min-height: 44px; padding-bottom: 8px;">
                      <h3 style="margin: 0; font-size: 15px; line-height: 20px; color: #2D1A0C; font-weight: bold; font-family: sans-serif;">
                        Bold & Brew Strong Instant Coffee
                      </h3>
                    </td>
                  </tr>
                  <tr>
                    <td align="center" style="padding-bottom: 15px;">
                      <span style="font-size: 13px; color: #7A6655; text-transform: uppercase; letter-spacing: 1px; font-weight: bold;">70:30 Blend</span>
                    </td>
                  </tr>
                  <tr>
                    <td align="center">
                      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                        <tr>
                          <td style="border-radius: 4px; background-color: #2D1A0C; text-align: center;">
                            <a href="https://boldandbrew.com/#/product/FwLQDmCKjzHz13A71sHJ" target="_blank" style="background-color: #2D1A0C; border: 1px solid #2D1A0C; font-family: sans-serif; font-size: 13px; line-height: 13px; text-decoration: none; padding: 12px 10px; color: #ffffff; font-weight: bold; display: block; border-radius: 4px; letter-spacing: 0.5px;">
                              Buy Now
                            </a>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
          
          </td>
      </tr>

      <tr>
        <td align="center" style="background-color: #1A0F05; padding: 40px 20px; color: #A49382; font-size: 12px; line-height: 20px;">
          <p style="margin: 0 0 10px 0; font-family: 'Georgia', serif; font-size: 16px; color: #D4AF37; letter-spacing: 2px;">BOLD & BREW</p>
          <p style="margin: 0 0 20px 0; color: #8A7663;">You are receiving this because you signed up to get awesome coffee updates on our website.</p>
          
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin: 0 auto 20px auto;">
            <tr>
              <td style="padding: 0 10px;"><a href="https://boldandbrew.com/#/" target="_blank" style="color: #D4AF37; text-decoration: none; font-weight: bold;">Website</a></td>
              <td style="padding: 0 10px; color: #4A3525;">•</td>
              <td style="padding: 0 10px;"><a href="https://www.instagram.com/theboldandbrew/" target="_blank" style="color: #D4AF37; text-decoration: none; font-weight: bold;">Instagram</a></td>
              <td style="padding: 0 10px; color: #4A3525;">•</td>
              <td style="padding: 0 10px;"><a href="https://boldandbrew.com/#/contact" target="_blank" style="color: #D4AF37; text-decoration: none; font-weight: bold;">Support</a></td>
            </tr>
          </table>
          
          <p style="margin: 0; font-size: 11px; color: #6E5B4B;">&copy; 2026 Bold & Brew Inc. All Rights Reserved.<br>
          <a href="https://wa.me/919310475549?text=Unsubscribe%20from%20Bold%20%26%20Brew%20emails" target="_blank" style="color: #A49382; text-decoration: underline;">Unsubscribe</a> from these updates.</p>
        </td>
      </tr>

    </table>
    
  </center>
</body>
</html>`;

      // Send email using existing Gmail helper
      await sendEmailViaGmail(
        customerEmail,
        "Subscriber",
        "Welcome to Bold & Brew!",
        htmlEmail
      );

      console.log('✅ Newsletter welcome email sent to:', customerEmail);
    } catch (error) {
      console.error('❌ Error sending newsletter email:', error);
    }
  });

// ================================================================================
// ADMIN PASSWORD RESET (OTP)
// ================================================================================
exports.requestAdminPasswordResetOTP = functions.https.onCall(async (data, context) => {
  const email = data.email?.trim();
  if (!email) {
    throw new functions.https.HttpsError('invalid-argument', 'Email is required.');
  }

  try {
    // 1. Find user by email
    const userRecord = await admin.auth().getUserByEmail(email);
    
    // 2. Check if user is an admin
    const userDoc = await db.collection('users').doc(userRecord.uid).get();
    if (!userDoc.exists || (userDoc.data().isAdmin !== true && userDoc.data().role !== "owner")) {
      throw new functions.https.HttpsError('permission-denied', 'Only admins can request a password reset OTP.');
    }

    // 3. Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // 4. Save to Firestore with expiration (10 minutes)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.collection('admin_password_reset_otps').doc(email).set({
      otp,
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      uid: userRecord.uid
    });

    // 5. Send Email
    const htmlEmail = `
      <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 500px; margin: auto; border: 1px solid #eee; border-radius: 8px;">
        <h2 style="color: #3e2723;">Admin Password Reset</h2>
        <p>Hello,</p>
        <p>You have requested a password reset for your Bold & Brew admin account. Your One-Time Password (OTP) is:</p>
        <h1 style="color: #bf360c; font-size: 32px; text-align: center; background: #faf7f5; padding: 10px; border-radius: 4px;">${otp}</h1>
        <p>This OTP will expire in 10 minutes.</p>
        <p>If you did not request this, please ignore this email.</p>
        <p style="font-size: 12px; color: #888; margin-top: 30px;">&copy; 2026 Bold & Brew Coffee</p>
      </div>
    `;

    await sendEmailViaGmail(email, "Admin", "Admin Password Reset OTP", htmlEmail);

    return { success: true, message: 'OTP sent successfully.' };

  } catch (error) {
    console.error('Error requesting OTP:', error);
    if (error.code === 'auth/user-not-found') {
      throw new functions.https.HttpsError('not-found', 'No user found with this email.');
    }
    throw new functions.https.HttpsError('internal', error.message || 'Failed to send OTP.');
  }
});

exports.verifyAdminPasswordResetOTP = functions.https.onCall(async (data, context) => {
  const { email, otp, newPassword } = data;
  if (!email || !otp || !newPassword) {
    throw new functions.https.HttpsError('invalid-argument', 'Email, OTP, and new password are required.');
  }

  try {
    const docRef = db.collection('admin_password_reset_otps').doc(email.trim());
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      throw new functions.https.HttpsError('not-found', 'No pending OTP request found for this email.');
    }

    const record = docSnap.data();

    // Verify OTP
    if (record.otp !== otp.trim()) {
      throw new functions.https.HttpsError('invalid-argument', 'Invalid OTP.');
    }

    // Verify expiration
    if (record.expiresAt.toDate() < new Date()) {
      throw new functions.https.HttpsError('failed-precondition', 'OTP has expired.');
    }

    // Update User Password
    await admin.auth().updateUser(record.uid, {
      password: newPassword
    });

    // Cleanup OTP record
    await docRef.delete();

    return { success: true, message: 'Password has been successfully reset.' };

  } catch (error) {
    console.error('Error verifying OTP:', error);
    throw new functions.https.HttpsError('internal', error.message || 'Failed to verify OTP and reset password.');
  }
});
// ================================================================================
// USER PASSWORD RESET (OTP)
// ================================================================================
exports.requestUserPasswordResetOTP = functions.https.onCall(async (data, context) => {
  const email = data.email?.trim();
  if (!email) {
    throw new functions.https.HttpsError('invalid-argument', 'Email is required.');
  }

  try {
    // 1. Find user by email
    const userRecord = await admin.auth().getUserByEmail(email);
    
    // 2. Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // 3. Save to Firestore with expiration (10 minutes)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.collection('user_password_reset_otps').doc(email).set({
      otp,
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      uid: userRecord.uid
    });

    // 4. Send Email
    const htmlEmail = `
      <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 500px; margin: auto; border: 1px solid #eee; border-radius: 8px;">
        <h2 style="color: #3e2723;">Password Reset Request</h2>
        <p>Hello,</p>
        <p>You have requested a password reset for your Bold & Brew account. Your One-Time Password (OTP) is:</p>
        <h1 style="color: #bf360c; font-size: 32px; text-align: center; background: #faf7f5; padding: 10px; border-radius: 4px;">${otp}</h1>
        <p>This OTP will expire in 10 minutes.</p>
        <p>If you did not request this, please ignore this email.</p>
        <p style="font-size: 12px; color: #888; margin-top: 30px;">&copy; 2026 Bold & Brew Coffee</p>
      </div>
    `;

    await sendEmailViaGmail(email, "Customer", "Password Reset OTP", htmlEmail);

    return { success: true, message: 'OTP sent successfully.' };

  } catch (error) {
    console.error('Error requesting OTP:', error);
    if (error.code === 'auth/user-not-found') {
      throw new functions.https.HttpsError('not-found', 'No account was found for this email address.');
    }
    throw new functions.https.HttpsError('internal', error.message || 'Failed to send OTP.');
  }
});

exports.verifyUserPasswordResetOTP = functions.https.onCall(async (data, context) => {
  const { email, otp, newPassword } = data;
  if (!email || !otp || !newPassword) {
    throw new functions.https.HttpsError('invalid-argument', 'Email, OTP, and new password are required.');
  }

  try {
    const docRef = db.collection('user_password_reset_otps').doc(email.trim());
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      throw new functions.https.HttpsError('not-found', 'No pending OTP request found for this email.');
    }

    const record = docSnap.data();

    // Verify OTP
    if (record.otp !== otp.trim()) {
      throw new functions.https.HttpsError('invalid-argument', 'Invalid OTP.');
    }

    // Verify expiration
    if (record.expiresAt.toDate() < new Date()) {
      throw new functions.https.HttpsError('failed-precondition', 'OTP has expired.');
    }

    // Update User Password
    await admin.auth().updateUser(record.uid, {
      password: newPassword
    });

    // Cleanup OTP record
    await docRef.delete();

    return { success: true, message: 'Password has been successfully reset.' };

  } catch (error) {
    console.error('Error verifying OTP:', error);
    throw new functions.https.HttpsError('internal', error.message || 'Failed to verify OTP and reset password.');
  }
});

// exports.listPickupAddresses = functions.region('asia-south1').https.onCall(async () => { throw new functions.https.HttpsError('unavailable','Removed'); });