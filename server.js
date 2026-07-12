require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const {
  PORT = 3000,
  ANTHROPIC_API_KEY,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  PUBLIC_BASE_URL = `http://localhost:${PORT}`,
} = process.env;

if (!ANTHROPIC_API_KEY) console.warn('⚠️  ANTHROPIC_API_KEY not set — /api/quote will fail');
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) console.warn('⚠️  Supabase env vars not set — bookings will fail');
if (!STRIPE_SECRET_KEY) console.warn('⚠️  STRIPE_SECRET_KEY not set — payments will fail');

const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;
const supabase = (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  : null;

const app = express();
app.use(cors());

// Stripe webhook needs the RAW body, so register it before express.json()
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(500).send('Stripe not configured');

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const bookingId = session.metadata?.bookingId;
    if (bookingId && supabase) {
      const { error } = await supabase
        .from('bookings')
        .update({ status: 'paid', stripe_session_id: session.id })
        .eq('id', bookingId);
      if (error) console.error('Failed to mark booking paid:', error.message);
    }
  }

  res.json({ received: true });
});

app.use(express.json());

// ---------- AI quote generation (Claude) ----------
app.post('/api/quote', async (req, res) => {
  try {
    const { description } = req.body;
    if (!description || !description.trim()) {
      return res.status(400).json({ error: 'description is required' });
    }

    const systemPrompt = `You are a pricing engine for a handyman marketplace called QuickTask.
Given a task description, classify it into one category and produce a fair, fixed, all-inclusive USD price.
Categories: assembly, mounting, plumbing, electrical, painting, repair, cleaning, other.
Base rates: assembly $70, mounting $80, plumbing $95, electrical $100, painting $120, repair $60, cleaning $90.
Adjust price up modestly for complexity, multiple items, or urgency; never below the category base rate.
Respond with ONLY valid JSON, no markdown fences, no preamble, in this exact shape:
{"category": "...", "price": 123, "reasoning": "one short sentence"}`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 300,
        system: systemPrompt,
        messages: [{ role: 'user', content: description }],
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Anthropic API error ${response.status}: ${text}`);
    }

    const data = await response.json();
    const raw = data.content?.find((b) => b.type === 'text')?.text || '{}';
    const cleaned = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);

    res.json({
      description,
      category: parsed.category || 'other',
      price: Math.round(Number(parsed.price) || 0),
      reasoning: parsed.reasoning || '',
    });
  } catch (err) {
    console.error('Quote generation failed:', err);
    res.status(500).json({ error: 'Failed to generate quote' });
  }
});

// ---------- Save booking ----------
app.post('/api/bookings', async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });

    const { name, email, phone, address, date, time, description, category, price } = req.body;
    if (!name || !email || !address || !description || !price) {
      return res.status(400).json({ error: 'Missing required booking fields' });
    }

    const { data, error } = await supabase
      .from('bookings')
      .insert({
        name, email, phone, address, date, time_window: time,
        task_description: description, category, price,
        status: 'pending_payment',
      })
      .select()
      .single();

    if (error) throw error;
    res.json({ booking: data });
  } catch (err) {
    console.error('Booking save failed:', err);
    res.status(500).json({ error: 'Failed to save booking' });
  }
});

// ---------- Stripe checkout session ----------
app.post('/api/create-checkout-session', async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { bookingId, description, price, email } = req.body;
    if (!bookingId || !price) return res.status(400).json({ error: 'bookingId and price are required' });

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: email,
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: { name: description?.slice(0, 120) || 'QuickTask service' },
          unit_amount: Math.round(price * 100),
        },
        quantity: 1,
      }],
      metadata: { bookingId: String(bookingId) },
      success_url: `${PUBLIC_BASE_URL}/success.html?booking=${bookingId}`,
      cancel_url: `${PUBLIC_BASE_URL}/index.html`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Checkout session failed:', err);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

app.use(express.static('public'));

app.listen(PORT, () => console.log(`QuickTask backend running on port ${PORT}`));
