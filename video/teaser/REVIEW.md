# Review: Surplus teaser "Two cents"

## Creative calls
- Concept "Two cents" (result first, then the pull-back), with the ledger as its middle. Not built: the
  ledger-only film, the split screen, "the agent that says no", the receipt (STORYLINES.md).
- The site's own "soot and lime" system (apps/web/src/theme.css), with its light theme as the one world
  change for the research card. Lime on the payoff number, the Sign button (the site's rule: the one
  action meant to be pressed) and the end mark; amber only on "Base mainnet".
- Every number comes from the invest-mainnet ledger of 27 Nov 2026 and adds up per brief:
  0.500000 revenue, 0.066324 for that brief's research, 0.200000 reserve, half of the remaining
  0.233676 invested (0.116838). Buy 0.023367 USDC for 28439 units of MSTRc (8 decimals, shown as
  0.00028439), sold for 0.023312, realized -0.000055.
- The brief card quotes the real fact from the brief the sale was attributed to (Strategy 10-K).
- The desk is not captured: it needs the owner's sign-in. The signature and ledger scenes are rebuilt
  from real labels and values, without the owner's wallet address.

## Measured, and not
- `check`: no errors. Kept warnings: lint density per scene file, and proxy count-up tweens (both
  intended).
- Music: HeyGen catalog track, 120 bpm measured by `beats`, beats on the half seconds after a 0.015 s
  trim, so every scene cut lands on a beat. Its build peaks at about 18.6 s, just before the payoff at 19 s,
  and its own ending sits under the end card. Gain 0.7, because the file peaks at 0 dBFS. The sound was
  measured, not heard.
- Phone sheet at 360 px: every headline and figure reads; the BaseScan addresses are small there, as
  supporting detail.

## Version 2
- S2 now shows the two real sales arriving as receipts (0x5c10...4ca4, 0xe93b...7bb3, +0.25 each).
- The payoff says "A test trade, capped at 0.50 USDC" (MAINNET_SPEND_CAP_USDC=0.50).
- Entrances vary: headlines drop in, ledger rows and names wipe, receipts arrive from the right,
  claim words land one by one, numbers count.
- Sound effects: a dry tick per ledger row (two takes alternating), a click on Sign, a pop over a low
  thump on the payoff, each placed by its measured peak one frame after its picture.
- BaseScan addresses at 44 px (were 36). Mix measured at -16.1 LUFS, peak -2.5 dBFS.

## Version 3
- S3 now shows the live storefront's own evidence card (Tesla, AI compute, 10-K quote, verified),
  captured at 2x from https://surplus-eosin-seven.vercel.app and cropped (assets/storefront-card.png). It
  is the storefront's one example, not the MSTR fact; the card cycles through steps and this is its
  "claim to quote" state.

## Weakest shot
- S2's receipts and S4's ledger are rebuilt from real values rather than captured, because the desk
  needs the owner's sign-in. A screen recording of the desk would make them the real thing too.
