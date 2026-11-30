# Surplus teaser: "Two cents"

GOAL:    a stranger on X or LinkedIn stops on a tiny number, and leaves knowing Surplus is an agent
         that pays for its own trades by selling cited research, and asks its owner before it spends.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps, 16:9 for the X and LinkedIn feeds
TIME:    30 s x 30 fps = 900 frames. Bed assumed 120 bpm (15 frames a beat, 2 s a bar) until a track
         is chosen; cuts and number hits move onto the real grid then.
LOOK:    The site's own "soot and lime" system (apps/web/src/theme.css), one world change.
         Home stage: soot #0f0f0f, ink #ffffff, dim #8d8d86, rules #272727. Second world, the research
         document: the site's light theme, #f0f0f0 ground, #000 ink, rules #d8d8d8, lime ink #4f6b17.
         Lime #dafa9c only on: the payoff number (S5) and the end mark (S7). Amber #ffa05c only where
         real money moves (the signature card's "Base mainnet" tag). Red #ff6b5b never (it means failed).
         Display: Archivo 500, -2% tracking. Hook figure 380 px; titles 84 px; ledger rows 56 px.
         Figures: DM Mono 400/500, tabular. Nothing on screen under 32 px.
         Layout hangs off a 160 px left edge like a ledger, never centred, except the end card.
         No shadows, no grain, no gradients: flat ink on flat ground, 1 px rules.
OBJECTS: a ledger (append-only rows: label left, signed amount right in mono, 1 px rule under each),
         a research brief card (claim, the verbatim quote in a bordered block, "10-K" chip, "verified"),
         an EIP-712 signature request (the payload's fields, a "Sign" action, the signer address),
         two Base transaction hashes with their basescan.org addresses, the wave mark of the logo.
MOTION:  enter: power3.out 0.5 s; move: power2.inOut 0.6 s; exit: power2.in 0.3 s; numbers count up
         over 0.6 s on power2.out; rows land on the beat, 2 beats apart. One hero move per shot.
SHOTS:
  S1 0.0-3.0   Hook. "0.023367" fills the frame width, bleeding past the right edge, "USDC" in dim
               mono. Reads: the number (0-1.2); "Our agent's first stock purchase" (1.2-3.0).
               Sound: bed enters on the first downbeat, a low hit on frame 0.
               Hand-off: the number shrinks toward the top-left as S2 begins.
  S2 3.0-6.0   Turn. Number sits small top-left. Reads: "Nobody handed it the money" (3.2-4.6);
               "It earned it selling research" (4.6-6.0). Sound: bed. Hand-off: a wipe to the light world.
  S3 6.0-10.0  Reveal, light world. Reads: "Surplus" (6.2-7.4); "Stock research where every fact cites
               the filing" (7.4-10.0), beside a real brief card from the catalogue, its quote marked
               verified. Sound: pop on the "verified" mark. Hand-off: wipe back to soot.
  S4 10.0-19.0 Proof, the real books of 27 Nov 2026. Rows land every 2 beats, amounts counting:
               "Brief sold twice on Base +0.500000", "Its research cost -0.066324",
               "Kept in reserve -0.200000", "Mandate invests half 0.116838".
               At 15.0 the agent proposes "MSTRc 0.023367" and the signature request opens:
               "Nothing moves until you sign" (15.2-17.4), signed by the owner (17.4-19.0).
               Sound: soft tick per row, click on Sign.
  S5 19.0-24.0 Payoff. The proposed 0.023367 grows back to full size, now lime: "Bought. 28,439 units
               of MSTRc" with tx 0x528d...9b5e (19.4-21.6); "Sold 16 minutes later. 0.023312" with
               tx 0x9447...dca5 and "-0.000055, on the books" (21.6-24.0). Sound: riser into impact on 19.0.
  S6 24.0-26.5 Claim. "Earn first. Ask first. Then invest." one phrase per beat, each replacing the last.
  S7 26.5-30.0 End card, centred. The wave mark draws itself, "Surplus" wipes in beside it,
               then "surplus-eosin-seven.vercel.app", "Built on Base for Stocks Maxxing Season",
               "Full demo this week"; small: "Research is informational, not investment advice."
               Holds from 27.8. Sound: bed resolves on a bar line, 1 s fade under the card.
BANNED:  small elements floating in the middle of the soot ground; glow, particles, gradients, glass;
         everything centred before S7; fade-and-slide-up on every element; text moving while read;
         three cards in a row; a title over a dimmed screenshot; the logo docked in a corner;
         any number not in the 27 Nov books; the words "unlock", "seamless", "revolutionize";
         any claim about returns or advice.
QA:      1.0 (hook legible as a thumbnail), 4.0, 8.5, 13.5, 16.5, 20.5, 23.0, 25.5, 29.0
