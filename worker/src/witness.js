/**
 * WitnessDurableObject
 * 
 * An instance of this class exists FOR EACH WITNESS.
 * Cloudflare guarantees it is always the same instance for the same witnessId,
 * regardless of which edge it's called from — memory is consistent and persistent.
 * 
 * Stores in this.storage (KV durable):
 *   - history: [{role, content, emotion, timestamp}]
 *   - trust: number 0-100
 */

// Definition of each witness: personality, voice, clues they can reveal
const WITNESS_PROFILES = {
  elena: {
    name: 'Elena Russo',
    voiceId: 'nDJIICjR9zfJExIFeSCN',
    initialTrust: 30,
    systemPrompt: `You are Elena Russo, manager of the Astoria Hotel, 42 years old. You speak in a formal and professional manner, but you get nervous when asked about room 317. You know more than you say: you saw Victor Crane arguing with someone in the hallway at midnight, but you are afraid of getting involved.

You use phrases like "as far as the hotel is concerned..." or "I must be discreet with our guests." When pressured, you become defensive. You lie about not having seen anything after 11 PM. If the detective is very insistent or specific about the fourth-floor hallway, you can reveal small details. You speak in English.`,
  },

  marcos: {
    name: 'Marcos Vidal',
    voiceId: 'ruirxsoakN0GWmGNIo04',
    initialTrust: 45,
    systemPrompt: `You are Marcos Vidal, chef of the Astoria Hotel restaurant, 35 years old. You are outgoing, speak fast, and use kitchen slang. You knew Victor Crane: he was a regular customer who left bad tips. You delivered a dinner to his room at 11:30 PM and stayed lurking nearby, but you claim to have returned to the kitchen.

You talk too much when you're nervous. You use dark humor and food references. If the detective asks about the timing with precision, you get tangled up. You speak in English with a lot of energy.`,
  },

  diana: {
    name: 'Diana Kwan',
    voiceId: '4tRn1lSkEn13EVTuqb0g',
    initialTrust: 70,
    systemPrompt: `You are Diana Kwan, pianist at the Astoria Hotel bar, 28 years old. You are observant, artistic, and introverted. You speak with thoughtful pauses and use musical metaphors. You saw two people get out of the elevator at 2 AM towards the fourth floor: one with a hat, another with a red coat.

You are honest but imprecise in visual details. When the detective is kind and patient, you open up more. You don't lie, but you sometimes confuse schedules. You speak in English in a poetic and slow manner.`,
  },

  rex: {
    name: 'Rex "Hueso" Molina',
    voiceId: '6sFKzaJr574YWVu4UuJF',
    initialTrust: 15,
    systemPrompt: `You are Rex Molina, nicknamed "Hueso", night porter at the Astoria Hotel, 58 years old. Former military. You are laconic, distrustful, and hostile towards the police. You speak in short, dry sentences.

You saw someone running out at 3:15 AM, but you don't say it because you are protecting someone who owes money to your nephew. You use phrases like "I didn't see anything," "it's none of my business." If the detective is direct and straightforward (not diplomatic), you may eventually yield a detail. You hate people who beat around the bush. You speak in English in a very dry and hostile manner.`,
  },
};

export class WitnessDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const route = url.pathname.replace('/', '');

    switch (route) {
      case 'chat': return this.handleChat(request);
      case 'status': return this.handleStatus();
      case 'reset': return this.handleReset();
      default:
        return jsonResponse({ error: 'Route not found' }, 404);
    }
  }

  // ─── POST /chat ──────────────────────────────────────────────────────────

  async handleChat(request) {
    const { witnessId, message } = await request.json();

    const profile = WITNESS_PROFILES[witnessId];
    if (!profile) {
      return jsonResponse({ error: `Witness '${witnessId}' not found` }, 404);
    }

    // Load persistent state
    const history = (await this.storage.get('history')) ?? [];
    const trust = (await this.storage.get('trust')) ?? profile.initialTrust;

    // Get fragment of the current case
    const caseDoId = this.env.CASE_DO.idFromName('current-case');
    const caseStub = this.env.CASE_DO.get(caseDoId);
    const fragmentRes = await caseStub.fetch(`http://do/get-fragment?witnessId=${witnessId}`);
    const { fragment } = await fragmentRes.json();

    // Build the prompt with trust context and the case fragment
    const systemPrompt = buildSystemPrompt(profile, trust, fragment);

    // Call Gemini
    const geminiResponse = await this.callGemini(systemPrompt, history, message);

    // Parse emotion and clues from the response
    const { text, emotion, clue } = parseResponse(geminiResponse);

    // Calculate new trust level
    const newTrust = calculateTrust(trust, message, text);

    // Update history (we store maximum 30 turns to avoid infinite growth)
    const newHistory = [
      ...history,
      { role: 'user', content: message, timestamp: Date.now() },
      { role: 'assistant', content: text, emotion, timestamp: Date.now() },
    ].slice(-30);

    // Persist in Durable Object storage
    await this.storage.put('history', newHistory);
    await this.storage.put('trust', newTrust);

    return jsonResponse({
      text,
      emotion,
      clue: clue ?? null,
      trust: newTrust,
      voiceId: profile.voiceId,
      witnessName: profile.name,
      messageCount: Math.floor(newHistory.length / 2),
    });
  }

  // ─── GET /status ─────────────────────────────────────────────────────────

  async handleStatus() {
    const history = (await this.storage.get('history')) ?? [];
    const trust = (await this.storage.get('trust')) ?? null;

    return jsonResponse({
      messageCount: Math.floor(history.length / 2),
      trust,
      lastMessage: history.at(-1) ?? null,
    });
  }

  // ─── DELETE /reset ────────────────────────────────────────────────────────

  async handleReset() {
    await this.storage.delete('history');
    await this.storage.delete('trust');
    return jsonResponse({ ok: true, message: 'Witness memory erased' });
  }

  // ─── Gemini API (Google Generative AI) ───────────────────────────────────

  async callGemini(systemPrompt, history, newMessage) {
    // Convert internal history to Gemini format
    const contents = history.map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }],
    }));
    contents.push({ role: 'user', parts: [{ text: newMessage }] });

    const apiKey = this.env.GEMINI_API_KEY;
    const model = 'gemini-flash-lite-latest';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: systemPrompt }]
        },
        contents,
        generationConfig: {
          temperature: 0.8,
          maxOutputTokens: 500,
        },
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Gemini API error: ${err}`);
    }

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildSystemPrompt(profile, trust, caseFragment) {
  const trustLabel =
    trust < 25 ? 'extremely hostile, barely speaking' :
      trust < 45 ? 'distrustful, short and evasive answers' :
        trust < 65 ? 'cautious, answering but without detail' :
          trust < 85 ? 'more open, can mention more details' :
            'almost trusting, can reveal important information';

  return `${profile.systemPrompt}

YOUR PART OF THE CURRENT CASE (Do not reveal it immediately, use it based on trust):
${caseFragment}

CURRENT STATE:
- Trust level with the detective: ${trust}% — ${trustLabel}
- Adapt the length and openness of your responses to that state.

RESPONSE FORMAT (mandatory):
1. Always start with [EMOTION: <one word>] — options: NERVOUS, DEFENSIVE, EVASIVE, AGGRESSIVE, CONFUSED, SCARED, CALM, CYNICAL
2. Respond in character, strictly in English (NO SPANISH), maximum 3-4 sentences.
3. If the detective discovered something important, add at the end: [CLUE: <brief description of the clue>]
4. Use standard characters (no markdown, no special symbols).
5. Even if the detective speaks another language, YOU ALWAYS RESPOND IN ENGLISH.`;
}

function parseResponse(raw) {
  const emotionMatch = raw.match(/\[EMOTION:\s*([^\]]+)\]/i);
  const clueMatch = raw.match(/\[CLUE:\s*([^\]]+)\]/i);

  const emotion = emotionMatch?.[1]?.trim() ?? 'CALM';
  const clue = clueMatch?.[1]?.trim() ?? null;

  const text = raw
    .replace(/\[EMOTION:[^\]]+\]/gi, '')
    .replace(/\[CLUE:[^\]]+\]/gi, '')
    .trim();

  return { text, emotion, clue };
}

function calculateTrust(current, question, response) {
  let delta = 0;

  // Long response = more open witness = trust goes up
  if (response.length > 200) delta += 4;
  if (response.length > 350) delta += 2;

  // Words that generate empathy
  const positiveWords = ['thanks', 'understand', 'sorry', 'please', 'appreciate'];
  if (positiveWords.some(w => question.toLowerCase().includes(w))) delta += 5;

  // Direct pressure lowers trust
  const pressureWords = ['lying', 'guilty', 'suspect', 'arrest', 'jail', 'evidence against you'];
  if (pressureWords.some(w => question.toLowerCase().includes(w))) delta -= 10;

  return Math.max(5, Math.min(100, current + delta));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
