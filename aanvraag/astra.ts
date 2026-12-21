// BuildCalc Astra: Supabase Edge Function die een gevelfoto door OpenAI (gpt-6.3-astra) laat bekijken.
// De OpenAI-sleutel staat alleen hier, als geheim OPENAI_API_KEY in Supabase. De app krijgt hem nooit te zien.
// Alleen wie de BuildCalc-sleutel van Inmeten heeft (jij, of een collega met de afgeleide sleutel) mag Astra gebruiken.
// Plaatsen: Supabase > Edge Functions > Deploy a new function > Via Editor, naam "astra", deze code erin, Deploy.
// Daarna: Edge Functions > Secrets > OPENAI_API_KEY = je sleutel van platform.openai.com.
// En bij de functie "astra" > Details: "Verify JWT" UIT (de functie controleert zelf je BuildCalc-sleutel).

const MODEL = 'gpt-6.3-astra';
const VERSIE = 'astra-1';
const MAX_BEELD = 8_000_000;   // data-URL, ongeveer 6 MB foto

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-buildcalc-sleutel',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const antwoord = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const B2D = { type: 'array', items: { type: 'integer' }, description: '[x_min, y_min, x_max, y_max], each 0-1000, relative to image width (x) and height (y)' };
const KTYPE = ['raamstel', 'deurstel', 'pui', 'dakkapel', 'latei', 'waterslag', 'boeideel', 'daklijst', 'paneel', 'overig'];
const VTYPE = ['vast glas', 'draairaam', 'klepraam', 'valraam', 'schuifraam', 'deur', 'paneel', 'bovenlicht', 'ventilatierooster', 'borstwering'];
const VAK = { type: 'object', additionalProperties: false, required: ['type', 'box_2d'], properties: { type: { type: 'string', enum: VTYPE }, box_2d: B2D } };
const SCHEMA_GEVEL = { type: 'object', additionalProperties: false, required: ['onderdelen', 'opmerking_gevel'], properties: {
  onderdelen: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'box_2d', 'vakken', 'confidence', 'opmerking'],
    properties: { type: { type: 'string', enum: KTYPE }, box_2d: B2D, vakken: { type: 'array', items: VAK }, confidence: { type: 'number', description: '0-1' }, opmerking: { type: 'string' } } } },
  opmerking_gevel: { type: 'string' } } };
const SCHEMA_KOZIJN = { type: 'object', additionalProperties: false, required: ['buitenkader', 'stijlen', 'dorpels', 'vakken', 'confidence', 'opmerking'], properties: {
  buitenkader: B2D,
  stijlen: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['x', 'y1', 'y2'], properties: { x: { type: 'integer' }, y1: { type: 'integer' }, y2: { type: 'integer' } } } },
  dorpels: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['y', 'x1', 'x2'], properties: { y: { type: 'integer' }, x1: { type: 'integer' }, x2: { type: 'integer' } } } },
  vakken: { type: 'array', items: VAK }, confidence: { type: 'number' }, opmerking: { type: 'string' } } };

const PROMPT_GEVEL = `This is a photo of a building facade, usually perspective-corrected (rectified) so the facade is seen straight on. It is for a Dutch painting company that paints window and door frames.
Find every frame unit (kozijn) on the facade, including high up and partly hidden ones, and the other paintable parts.
For each one give:
- type: raamstel (window frame), deurstel (door frame, maybe with side or top lights), pui (large shopfront or glass wall), dakkapel, or: latei (lintel above a frame), waterslag (sill below a frame), boeideel, daklijst, paneel, overig.
- box_2d: [x_min, y_min, x_max, y_max], integers 0-1000, relative to the image width and height. For frames use the OUTER edge of the frame, not the brick opening and not the sill.
- vakken: the main openings inside a frame (vast glas, draairaam, klepraam, valraam, schuifraam, deur, paneel, bovenlicht, ventilatierooster, borstwering) with box_2d. Let the vakken fill the whole frame: neighbouring vakken share their edge on the centre line of the mullion (stijl) or transom (dorpel) between them, so every stijl and dorpel can be counted. Empty for latei, waterslag and similar.
- confidence 0-1: how sure you are. Below 0.6 if partly hidden, very small or unclear.
- opmerking: short Dutch note, may be empty.
Only include parts a painter paints: wooden or plastic frames, doors, panels, lintels, sills, fascias. Do NOT include sunshades or awnings (zonnescherm, markies), air-conditioning units or their pipes, rain pipes and drains, lamps, cables, meters, mailboxes, plants, furniture, cars or other objects.
Do NOT estimate sizes in mm or cm. Only boxes.
Boxes of different frames must not overlap. Order: ground floor left to right, then each floor upwards.
opmerking_gevel: one short Dutch sentence about the facade.`;
const PROMPT_KOZIJN = `This is a crop of ONE window or door frame unit (kozijn) from a facade photo. The kozijn is roughly in the middle, with a small margin of wall around it. Coordinates are integers 0-1000 relative to THIS crop.
Give:
- buitenkader: box_2d [x_min, y_min, x_max, y_max] of the OUTER edge of the frame.
- stijlen: every vertical frame member INSIDE the frame (mullions between openings), as its centre line x with y1 to y2 where it runs. Not the two outer vertical sides.
- dorpels: every horizontal member INSIDE the frame (transoms), as centre line y with x1 to x2. Not the top and bottom outer sides.
- vakken: every opening (vast glas, draairaam, klepraam, valraam, schuifraam, deur, paneel, bovenlicht, ventilatierooster, borstwering) with box_2d. Opening sashes often have a thicker frame or visible hinges.
- confidence 0-1 and a short Dutch opmerking.`;

// Mag deze BuildCalc-sleutel Astra gebruiken? Dezelfde controle als Inmeten (functie inm_rol uit supabase.sql).
async function sleutelOk(sleutel: string): Promise<boolean> {
  const url = Deno.env.get('SUPABASE_URL'), sr = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !sr || !sleutel) return false;
  const r = await fetch(`${url}/rest/v1/rpc/inm_rol`, { method: 'POST', headers: { apikey: sr, Authorization: `Bearer ${sr}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_sleutel: sleutel }) });
  return r.ok;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return antwoord(405, { fout: 'Alleen POST.' });
  const openai = Deno.env.get('OPENAI_API_KEY');
  if (!openai) return antwoord(500, { fout: 'In Supabase staat nog geen OPENAI_API_KEY (Edge Functions > Secrets).' });
  if (!await sleutelOk(req.headers.get('x-buildcalc-sleutel') || '')) return antwoord(403, { fout: 'Je BuildCalc-sleutel klopt niet. Koppel eerst Inmeten met Supabase in de app.' });
  let v: { stap?: string; beeld?: string; denk?: string };
  try { v = await req.json(); } catch { return antwoord(400, { fout: 'Geen geldige vraag.' }); }
  if (v.stap === 'test') return antwoord(200, { versie: VERSIE, model: MODEL, ok: true });
  const kozijn = v.stap === 'kozijn';
  if (typeof v.beeld !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(v.beeld) || v.beeld.length > MAX_BEELD) return antwoord(400, { fout: 'De foto ontbreekt of is te groot.' });
  const denk = ['low', 'medium', 'high'].includes(v.denk || '') ? v.denk : 'medium';
  const body = { model: MODEL, reasoning: { effort: denk }, max_output_tokens: 32000,
    input: [{ role: 'user', content: [{ type: 'input_text', text: kozijn ? PROMPT_KOZIJN : PROMPT_GEVEL }, { type: 'input_image', image_url: v.beeld, detail: 'high' }] }],
    text: { format: { type: 'json_schema', name: kozijn ? 'kozijn_indeling' : 'gevel_kozijnen', strict: true, schema: kozijn ? SCHEMA_KOZIJN : SCHEMA_GEVEL } } };
  const r = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openai}` }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = j?.error?.message || `OpenAI gaf fout ${r.status}`;
    const geld = /quota|billing|credit|insufficient/i.test(m);
    return antwoord(geld ? 402 : r.status === 401 ? 502 : r.status, { fout: geld ? 'Het tegoed op je OpenAI-account is op. Stort bij op platform.openai.com.' : r.status === 401 ? 'De OpenAI-sleutel in Supabase klopt niet of is ingetrokken.' : r.status === 404 ? `Model ${MODEL} niet gevonden voor deze OpenAI-sleutel.` : m });
  }
  const delen = (j.output || []).flatMap((o: { content?: unknown[] }) => o.content || []) as { type: string; text?: string; refusal?: string }[];
  const weiger = delen.find(c => c.type === 'refusal'); if (weiger) return antwoord(422, { fout: 'Astra weigerde: ' + weiger.refusal });
  if (j.status === 'incomplete') return antwoord(422, { fout: 'Het antwoord van Astra was niet af. Probeer het opnieuw.' });
  const tekst = delen.filter(c => c.type === 'output_text').map(c => c.text).join('');
  let data; try { data = JSON.parse(tekst); } catch { return antwoord(502, { fout: 'Astra gaf geen bruikbaar antwoord terug.' }); }
  return antwoord(200, { versie: VERSIE, model: j.model || MODEL, gebruik: j.usage || {}, data });
});
