# Phone Test Checklist — Testing with Real Money

**For testers. No technical words. Two phones, plain steps.**

You are testing a real website with **real money**. Nothing here is pretend.
You will use a small amount (about ₦1,000–₦2,000) and get almost all of it back
through the withdrawal test.

You only need to do three things: follow each step in order, tick the box that
matches what happened, and write down anything strange you saw.

If a step does not work, **do not try to fix it**. Tick PROBLEM, write what you
saw on the screen, take a screenshot, and move to the next step.

---

## Two phones, two people

- **Phone 1 — "the guest".** A normal customer. They buy a ticket and go to the door.
- **Phone 2 — "the door".** Staff. They check the guest's ID, approve the money
  withdrawal, and scan the ticket at the gate.

If you are testing alone, you can use one phone and one laptop — but two phones is easier.

## What you need before you begin

- [ ] Phone 1 and Phone 2, both with internet
- [ ] A real bank card or transfer app on Phone 1, with about ₦1,000–₦2,000 available
- [ ] Phone 1's real bank account number (so the withdrawal has somewhere to go)
- [ ] A photo of an ID card (NIN or BVN slip) saved on Phone 1 — or the 11 numbers on it
- [ ] The door PIN, if you are the one testing Phone 2
- [ ] About 45 minutes, and a pen or your phone's notes app

### One rule that saves confusion

Everything that moves money is written down. Every time the balance changes,
write the new number in the box on that step. If two numbers ever disagree, that
is a real problem worth reporting — not your mistake.

---

# BEFORE YOU START — The 2-minute setup check

*Do this before you spend any money.*

### 1. Open the website on both phones

- On Phone 1, open **hs86eapp.netlify.app**
- On Phone 2, open the same address in a different browser (or on a second phone)

**You should see:** Both phones show the Hot Since 86 home page with the gold and
black styling. Nothing looks broken or half-loaded.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### 2. Check you have money ready

- On Phone 1, open your banking app or the card you plan to use
- Confirm you can see at least ₦1,000 available

**You should see:** You can see the money in your banking app. Do not pay for anything yet.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### 3. Write down your starting numbers

- On Phone 1, log in and open **Wallet**
- Write the wallet balance here →

**You should see:** You can see a wallet balance (it may be ₦0 if this is a new
account). This number is your starting point — you will compare against it later.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

---

# PHONE 1 — TESTER A: The Guest

*A normal customer: signs up, adds money, buys, verifies, withdraws.*

### A1. Create your account and log in

- Tap **Sign Up** and create an account with a real email you can open
- Log in with that email and password
- Tap **Log Out** when you reach the dashboard
- Log back in again

**You should see:** You reach your dashboard. Logging out and back in both work
smoothly, with no error message.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A2. Turn on the 6-digit security code

- On the dashboard, find the box that says **Identity & two-factor**
- Tap **Manage 2FA**
- Choose **App (TOTP)** and tap **Set up app**
- Scan the square code with an authenticator app on your phone, then type the 6 numbers it shows

**You should see:** The box now says **App (TOTP) enabled** with a green tick.
You are asked for these 6 numbers when you deposit or withdraw.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A3. Add real money to your wallet

- Go to **Wallet** and tap **Deposit**
- Type a small amount, for example **₦1,000**
- Type the 6-digit security code if asked
- Complete the real payment on the Flutterwave screen with your card or transfer
- You will be brought back to the website

**You should see:** Your wallet balance goes up by exactly the amount you paid —
₦1,000 becomes ₦1,000. The money appears once, not twice. Write the new balance →

> **Careful:** This is real money leaving your account. Check your banking app
> afterwards: it should show **one** payment, not two.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A4. Check your receipt

- On **Wallet**, open the list of transactions
- Tap the newest one

**You should see:** The receipt shows the right amount in ₦, today's date and time,
and says **completed**. An email receipt may also arrive.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A5. Buy an event ticket with your wallet money

- Go to **Events** and open the test event
- Choose a ticket type and quantity of 1
- When asked how to pay, choose **wallet**
- Confirm the purchase

**You should see:** The money is taken from your wallet once. Your wallet balance
goes down by exactly the ticket price. Write the new balance →

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A6. Find your ticket

- Go back to **Dashboard**, or open **Tickets**
- Look at the ticket that just appeared

**You should see:** Your ticket is there and says **Ready**. It shows the right
event and the right ticket type. **Do not use it yet** — the door will scan it later.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A7. Check the ticket email

- Open the email inbox for the address you signed up with
- Find the ticket email and open the ticket link inside it

**You should see:** The email arrives within a few minutes and the link opens your
ticket. If no email arrives, tick PROBLEM and write the email address you used.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

> **Why the ticket says "Ready"**
> "Ready" means the ticket is valid and has not been used yet — it is waiting for
> the door. After the door scans it for the first time, it changes to something
> like "Checked In".

### A8. Open the ID screen and check it does nothing by itself

- Go to **Dashboard**
- In the Identity box, tap **Verify ID**
- Look at the pop-up that opens — then close it with the X without typing anything
- Look at your Identity box again

**You should see:** The pop-up opens cleanly and closing it changes nothing. Your
status still says **Not verified**. Opening the screen must never send anything on its own.

> **Careful:** This is an important check. If simply opening the screen changes
> your status to "Under review", tick PROBLEM and screenshot it immediately.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A9. Send your ID

- Tap **Verify ID** again
- Choose **NIN** (or **BVN** if that is what you have)
- Either tap **Choose a file** and pick a photo of your ID slip, or type the 11 numbers from the slip
- Tap the gold button at the bottom

**You should see:** The button stays greyed out until you have added a photo or
typed all 11 numbers. After you send it, your status changes to **Under review**.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A10. Wait for approval (Phone 2 will do this)

- Leave this for now — go to the Phone 2 section and come back
- When Phone 2 has approved you, pull down to refresh your Identity box

**You should see:** Your status changes from **Under review** to **Verified**, and
the box turns green with the message that withdrawals are unlocked.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A11. Ask for a withdrawal

- Go to **Wallet** and tap **Withdraw**
- Type an amount — at least ₦500
- Type your real 10-digit bank account number and choose your bank

**You should see:** You are shown the amount you will receive after the fee, and
the fee itself. The fee is ₦100 for amounts under ₦10,000 and ₦200 for ₦10,000 and
above. Check the numbers look right, then continue.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A12. Enter your 6-digit code

- Type the 6-digit code your authenticator app shows
- First, deliberately type a **wrong** code to see what happens
- Then type the correct code

**You should see:** With the wrong code you get a clear error and the button
returns to normal — it does not spin forever. With the right code the pop-up
closes on its own, no freezing.

> **Careful:** If the button stays stuck on **"Confirming…"** and never finishes,
> that is a PROBLEM. Note the time and screenshot it.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### A13. Check the money is held, not gone

- Look at your wallet after the pop-up closes

**You should see:** The withdrawal shows as **RESERVED** (held). The amount is set
aside but has not left yet — Phone 2 must approve it. Write the amount →

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

> **There is no "try another method" button**
> The code pop-up has no way to switch method. To change it: close the pop-up,
> open **Manage 2FA**, change the method, then start the withdrawal again.

---

# PHONE 2 — TESTER B: The Door

*Staff only: approve, then scan at the gate.*

### B1. Open the staff area

- On Phone 2, go to **hs86eapp.netlify.app/admin/withdrawals**
- Type the staff PIN
- First try a wrong PIN, then the correct one

**You should see:** The wrong PIN is refused and nothing opens. The correct PIN
opens a screen with three tabs: **Withdrawals**, **Events** and **KYC**.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B2. Approve the guest's ID

- Tap the **KYC** tab
- Find Tester A's entry — it shows only the last 4 digits of their ID, never the whole number
- If there is a photo attached, tap **Open slip** to check it
- Tap **Approve**

**You should see:** The entry disappears from the list and a message confirms the
customer is now verified. Tester A's phone now shows **Verified**.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B3. Try to reject without a reason

- Find another entry (or ask Tester A to send a second ID)
- Tap **Reject** without typing anything in the reason box

**You should see:** The screen refuses and asks you to type a reason first. Nothing
is sent. This protects the customer from being rejected without explanation.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B4. Pay the guest their money

- Tap the **Withdrawals** tab
- Find Tester A's amount — it says **RESERVED**
- Tap **Approve & Pay**

**You should see:** The request is paid. **Real money arrives in Tester A's bank
account** — check the banking app after a few minutes. Note the time you approved →

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B5. Test the refund instead (optional)

- Ask Tester A to request a second, small withdrawal
- This time tap **Reject & Reverse** instead of approving

**You should see:** The held money goes back into Tester A's wallet and the
withdrawal is marked reversed. Tester A's balance returns to what it was before they asked.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B6. Open the scanner

- On Phone 2, go to **hs86eapp.netlify.app/scan**
- Type the door PIN and allow the camera when your phone asks
- Choose the correct event from the list

**You should see:** The camera turns on and you can see a square box to line up the
ticket code. The page does not scroll sideways.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B7. Let the guest in — first scan

- On Phone 1, open the ticket and show the square code
- On Phone 2, line the code up inside the box

**You should see:** **Green** result. It says the ticket has been checked in and
shows the guest's name.

> **Normal, not a problem:** You may see a small note saying something about
> WordPress sync being pending. That is normal and the entry is still valid. Do
> not turn the guest away, and do not mark it as a problem.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B8. THE CHEAT TEST — scan the same ticket again immediately

- Take a screenshot of the ticket code on Phone 1
- On Phone 2, scan that screenshot right away
- Now open the ticket email on another phone and try to scan that one too

**You should see:** **Red** result saying **ALREADY SCANNED / ADMISSION DENIED**.
The guest is refused both times and can only enter once.

> **Careful:** This is the single most important check in the whole test. Do it
> twice, back to back, within seconds. If the door ever lets the same ticket in a
> second time, stop and report it urgently — that is the exact problem this test
> exists to catch.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B9. Try a fake or wrong ticket

- Point the camera at any random barcode or QR code that is not a ticket
- Or scan a ticket for a completely different event

**You should see:** **Red** result. It is refused with a clear message and nobody is let in.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

### B10. Finish and log out

- On both phones, go to your account and tap **Log Out**
- Confirm you are returned to the home page

**You should see:** Both phones log out cleanly and you can no longer see any account details.

`☐ Worked` `☐ Problem` `☐ Skipped` — What you saw / time: ______________________

---

# WRAPPING UP — What to send back

Write these five numbers down before you close anything:

- [ ] Money I added (deposit): ₦ ____________
- [ ] Ticket price paid: ₦ ____________
- [ ] Money I asked to withdraw: ₦ ____________
- [ ] Money that actually arrived in my bank: ₦ ____________
- [ ] Wallet balance at the very end: ₦ ____________

Then answer these in one line each:

- [ ] Did any amount appear twice, or disappear?
- [ ] Did any screen freeze, spin forever, or show an error?
- [ ] Did the door ever let the same ticket in twice?
- [ ] Did any email fail to arrive?
- [ ] Was anything hard to read or hard to tap on the phone?

> **Please send, for anything that looked wrong**
> 1. A screenshot of the screen
> 2. The time it happened
> 3. What you expected to happen, and what happened instead
>
> Do not try to fix anything, and do not repeat a failed payment more than once —
> report it instead so no extra money is charged.

> **One honest warning about the ticket list**
> The website currently keeps part of its ticket information in a way that can
> reset itself on the hosting service. While the fix is being deployed, it is
> possible for a ticket to look unfamiliar to the scanner after a quiet period. If
> the door refuses a ticket that should be valid, note the exact message on the
> screen and the time — do not force entry, and do not mark it as a cheat. We will
> compare it against the server record.

## Tester names & date

Tester A (guest): ______________________________

Tester B (door): ______________________________

Date / time: ______________________________

Overall: `☐ Everything worked` `☐ Worked with problems` `☐ Something broke`

## Anything else you noticed

```
_______________________________________________
_______________________________________________
_______________________________________________
_______________________________________________
```

---

*Hot Since 86 Entertainment · Tester checklist · Plain-language version.
Every expected result above matches what the website actually does today.*
