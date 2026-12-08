// The instant reply sent after a scorecard submission. Copy is from the Dec 2026 brief.
import { escapeHtml, firstName } from './util.js';

// The weakest-area advice, word for word from GROUPS[].fix in scorecard/index.html.
// A test checks that the two match, so the page and the email never disagree.
export const AREA_ADVICE = {
  Ownership: 'Give one person in the business, outside IT, accountability for what AI is meant to change. Until that person has a name, nothing else on this list holds.',
  Workflows: 'Choose three workflows and write down what each costs today. Without that baseline you cannot show a return, however good the tools are.',
  Adoption: 'Find out how many paid seats are in regular use, then make line managers responsible for use in their teams. Training alone will not move this.',
  Value: 'Pick one workflow, agree the measure, and record it before and after, including what the AI costs to run. One proven net change is worth more than any usage figure.',
  None: 'All four areas score well. Keep the measures in place as you extend to more workflows.',
};

const BAND_COPY = {
  'Tools without a plan':
    "Your business is paying for AI faster than anyone owns the result. That's the most common place to be, and the easiest to fix. The first move isn't another tool; it's naming one owner and picking three workflows.",
  'Pockets of value':
    "Some people are getting real results, but the business as a whole isn't. The fix is to take one workflow, redesign it end to end, and measure the before and after.",
  'Implementation is working':
    "You're ahead of most UK firms. The question now is scale: extending what works to the next workflows without losing the measures.",
};

// Charles's standard Phase17 signature (email-signatures/phase17-email-signature.html),
// without its scorecard promotion, since the reader has just taken it.
const SIGNATURE = `<table cellpadding="0" cellspacing="0" border="0" style="font-family:Arial,Helvetica,sans-serif;color:#15201A;font-size:13px;line-height:1.45;">
  <tr><td style="padding:0 0 6px 0;"><span style="font-family:Georgia,'Times New Roman',serif;font-size:16px;font-weight:bold;color:#15201A;">Charles Nas-Omogiafo</span><br><span style="color:#4A544E;">Founder</span></td></tr>
  <tr><td style="padding:8px 0 8px 0;border-top:2px solid #15201A;"><span style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:bold;color:#15201A;letter-spacing:-0.5px;">Phase</span><span style="font-family:'Courier New',Courier,monospace;font-size:16px;font-weight:bold;color:#15201A;background-color:#D4F36B;padding:1px 4px;margin-left:2px;">17</span><br><span style="color:#4A544E;font-size:12px;">AI implementation for growing businesses</span></td></tr>
  <tr><td style="padding:2px 0 0 0;font-size:12px;"><a href="mailto:cnasomogiafo@phaseseventeen.com" style="color:#1F4D3F;text-decoration:none;">cnasomogiafo@phaseseventeen.com</a><span style="color:#D9D6CC;">&nbsp;|&nbsp;</span><a href="https://phaseseventeen.com" style="color:#1F4D3F;text-decoration:none;">phaseseventeen.com</a></td></tr>
  <tr><td style="padding:10px 0 0 0;font-size:10px;line-height:1.4;color:#8A928C;">PHASE17 LTD &middot; Registered in England &amp; Wales &middot; Company no. 17488592 &middot; Registered office: 128 City Road, London, EC1V 2NX</td></tr>
</table>`;

export function scorecardEmail(env, lead) {
  const name = firstName(lead.name, lead.email);
  const p = (s) => `<p style="margin:0 0 14px 0;">${s}</p>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#15201A;max-width:600px;">
${p(name ? `Hi ${escapeHtml(name)},` : 'Hi,')}
${p(`Thanks for taking the AI Value Gap Scorecard. You scored <b>${lead.score} out of 24: ${escapeHtml(lead.band)}</b>.`)}
${p(escapeHtml(BAND_COPY[lead.band]))}
${p(lead.area === 'None'
    ? escapeHtml(AREA_ADVICE.None)
    : `Your weakest area was <b>${escapeHtml(lead.area)}</b>. That's usually where to start. ${escapeHtml(AREA_ADVICE[lead.area] || '')}`)}
${p(`To work out which three workflows are worth changing, use the Three-Workflow Shortlist I use with clients. You can <a href="${env.SITE_URL}/resources/three-workflow-shortlist/" style="color:#1F4D3F;">score your own workflows online</a>, or if you'd rather work on paper, <a href="${env.SHORTLIST_URL}" style="color:#1F4D3F;">download the PDF (blank worksheet with a worked example at the back)</a>.`)}
${p(`If you'd like a second opinion on your result, I keep 20-minute calls free for exactly that. No pitch, just one stuck workflow and what I'd do about it: <a href="${env.BOOKING_URL}" style="color:#1F4D3F;">book a call</a>`)}
${p('Charles')}
${SIGNATURE}
</div>`;
  return { subject: `Your AI Value Gap score: ${lead.score}/24`, html };
}
