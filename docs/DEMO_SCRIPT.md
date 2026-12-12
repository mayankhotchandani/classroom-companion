# Demo script (5–8 minutes)

Setup before recording: `npm run seed -- --reset`, `npm start`, three Telegram accounts (Arjun the teacher, Aarav and Priya the students). Priya does not link. Keep the phone screen and the Mini App side by side.

| Time | Show | Say |
|---|---|---|
| 0:00–0:40 | The problem: the WhatsApp screenshots from the input pack | Who this is for, and the one question the teacher asks each morning. |
| 0:40–1:30 | Aarav links with `/start CC-…`. Priya types "hi" and is asked for her code. | Identity comes from a code bound to a person, not from a name. |
| 1:30–2:30 | Arjun types "8B: Exercise 4.2 questions 1 to 8, due tomorrow evening". Confirm. | Model extracts; code resolves "tomorrow evening" in school time. Nothing is created before Confirm. Double-tap Confirm. |
| 2:30–3:30 | Aarav taps "Got it", then "stuck on question 5". Open the attention list. | Aarav shows as stuck with the reason. Priya shows as "not on Telegram yet". |
| 3:30–4:15 | Arjun changes the deadline in the Mini App. Aarav is told. Run the reminder trigger. | Aarav is not nagged while blocked; the teacher gets the alert. Re-run the trigger: nothing is sent twice. |
| 4:15–5:30 | Aarav sends a photo. Arjun gives "please revise" feedback in the Mini App. Show Aarav's view. | Feedback reaches Telegram and the app; the state moves to needs revision. |
| 5:30–6:15 | Kavya opens 8A (403). Aarav opens the teacher view (403). | Server-side checks. The button being hidden is not what protects the data. |
| 6:15–7:30 | How AI was used, and where I overrode it: the model never sets deadlines, I cut the "who is at risk" query, and I removed nagging of blocked students. | Use the README's "How AI tools were used" section. |

Keep the demo to the minimum scenario. Do not show the code unless asked.
