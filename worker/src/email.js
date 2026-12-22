// The instant reply sent after a scorecard submission. Copy is from the Dec 2026 brief.
import { escapeHtml, firstName } from './util.js';

// The weakest-area advice, word for word from GROUPS[].fix in scorecard/index.html (double-quoted there).
// A test checks that the two match, so the page and the email never disagree.
export const AREA_ADVICE = {
  'Your time':
    "Write down the five decisions you're asked to make most often, and agree which ones the team can make without you. That frees hours before any AI is involved.",
  'Winning work':
    "Start with a same-day first reply and one place where every enquiry is logged, with follow-ups that don't rely on anyone's memory.",
  'Repeat work':
    "Pick the job your team does by hand most often, such as retyping details or chasing, and time it for a week. That's usually the first job worth handing to AI.",
  'Know-how':
    "Write down your three most repeated processes, starting with whatever only one person knows how to do. AI can only take on work that's been written down.",
  None: "All four areas score well. The question now is what to build next.",
};

const BAND_COPY = {
  'Everything runs through you':
    "The business grows only as fast as your diary allows. That's the most common place to be, and the most fixable. The first move isn't a new tool; it's taking one area off your plate.",
  'It waits on you in places':
    "Parts of the business run without you, and parts still stall when you're busy. The fix is to take one job in your weakest area and change how it runs, end to end.",
  'Ready to grow':
    "You're ahead of most owner-led businesses. The question now is what to build next, so more work doesn't mean more people.",
};

// Charles's standard Phase17 signature (email-signatures/phase17-email-signature.html),
// without its scorecard promotion, since the reader has just taken it.
const SIGNATURE = `<table cellpadding="0" cellspacing="0" border="0" style="font-family:Arial,Helvetica,sans-serif;color:#15201A;font-size:13px;line-height:1.45;">
  <tr><td style="padding:0 0 6px 0;"><span style="font-family:Georgia,'Times New Roman',serif;font-size:16px;font-weight:bold;color:#15201A;">Charles Nas-Omogiafo</span><br><span style="color:#4A544E;">Founder</span></td></tr>
  <tr><td style="padding:8px 0 8px 0;border-top:2px solid #15201A;"><span style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:bold;color:#15201A;letter-spacing:-0.5px;">Phase</span><span style="font-family:'Courier New',Courier,monospace;font-size:16px;font-weight:bold;color:#15201A;background-color:#D4F36B;padding:1px 4px;margin-left:2px;">17</span><br><span style="color:#4A544E;font-size:12px;">AI consultancy for owner-led businesses</span></td></tr>
  <tr><td style="padding:2px 0 0 0;font-size:12px;"><a href="mailto:cnasomogiafo@phaseseventeen.com" style="color:#1F4D3F;text-decoration:none;">cnasomogiafo@phaseseventeen.com</a><span style="color:#D9D6CC;">&nbsp;|&nbsp;</span><a href="https://phaseseventeen.com" style="color:#1F4D3F;text-decoration:none;">phaseseventeen.com</a></td></tr>
  <tr><td style="padding:10px 0 0 0;font-size:10px;line-height:1.4;color:#8A928C;">PHASE17 LTD &middot; Registered in England &amp; Wales &middot; Company no. 17488592 &middot; Registered office: 128 City Road, London, EC1V 2NX</td></tr>
</table>`;

// "Tuesday 13 January" and "10:20", in UK time.
export function ukDayAndTime(start) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(start));
  const g = (t) => f.find((x) => x.type === t)?.value || '';
  return { day: `${g('weekday')} ${g('day')} ${g('month')}`, time: `${g('hour')}:${g('minute')}` };
}

// The confirmation sent after a new call booking (brief: booking confirmation email, Dec 2026).
// Copy is word for word from the brief. No price.
//   booking: { name, email, start, meetingLink }
export function bookingEmail(env, booking) {
  const name = firstName(booking.name, booking.email);
  const { day, time } = ukDayAndTime(booking.start);
  const p = (s) => `<p style="margin:0 0 14px 0;">${s}</p>`;
  const link = /^https:\/\//.test(String(booking.meetingLink || '')) ? booking.meetingLink : '';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#15201A;max-width:600px;">
${p(name ? `Hi ${escapeHtml(name)},` : 'Hi,')}
${p(`Thanks for booking a call for ${day} at ${time} (UK time). It's 20 minutes, and there's no pitch.`)}
${p('To get the most from it, bring one job in your business that still waits on you, or takes your team longer than it should. We\'ll work out whether it\'s worth fixing and what the next step would be.')}
${link ? p(`You can join here: <a href="${escapeHtml(link)}" style="color:#1F4D3F;">${escapeHtml(link)}</a>`) + '\n' : ''}${p('If the time stops working, cancel from your invite confirmation and pick a new time. No problem at all.')}
${p('Charles')}
${SIGNATURE}
</div>`;
  return { subject: `Your call with Charles on ${day}, ${time}`, html };
}

export function scorecardEmail(env, lead) {
  const name = firstName(lead.name, lead.email);
  const p = (s) => `<p style="margin:0 0 14px 0;">${s}</p>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#15201A;max-width:600px;">
${p(name ? `Hi ${escapeHtml(name)},` : 'Hi,')}
${p(`Thanks for taking the Owner Bottleneck Scorecard. You scored <b>${lead.score} out of 24: ${escapeHtml(lead.band)}</b>.`)}
${p(escapeHtml(BAND_COPY[lead.band]))}
${p(lead.area === 'None'
    ? escapeHtml(AREA_ADVICE.None)
    : `Your weakest area was <b>${escapeHtml(lead.area)}</b>. That's usually where to start. ${escapeHtml(AREA_ADVICE[lead.area] || '')}`)}
${p(`To work out which three jobs are worth changing first, use the Three-Workflow Shortlist I use with clients. You can <a href="${env.SITE_URL}/resources/three-workflow-shortlist/" style="color:#1F4D3F;">score your own workflows online</a>, or if you'd rather work on paper, <a href="${env.SHORTLIST_URL}" style="color:#1F4D3F;">download the PDF (blank worksheet with a worked example at the back)</a>.`)}
${p(`If you'd like a second opinion on your result, I keep 20-minute calls free for exactly that. No pitch, just one job that still waits on you and what I'd do about it: <a href="${env.BOOKING_URL}" style="color:#1F4D3F;">book a call</a>`)}
${p('Charles')}
${SIGNATURE}
</div>`;
  return { subject: `Your Owner Bottleneck score: ${lead.score}/24`, html };
}
