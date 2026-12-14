# Dukaan shop manager

Files: `app.html` (the app), `server.js` (stores data, receives WhatsApp orders).

## 1. Run on your own computer
1. Install Node.js 18 or newer from nodejs.org.
2. In this folder run:
   - Mac/Linux: `APP_PASSWORD="choose-a-long-password" node server.js`
   - Windows PowerShell: `$env:APP_PASSWORD="choose-a-long-password"; node server.js`
3. Open http://localhost:3000

Data is saved in the `data` folder, with one automatic backup file per day. Copy that folder somewhere safe now and then.

## 2. Put it online (needed for WhatsApp, phones and camera scanning)
Use any Node.js host or small VPS that gives you **HTTPS** and a **disk that is not wiped on restart**.
Start command: `node server.js`. Set `DATA_DIR` to the persistent disk.

## 3. WhatsApp automatic orders
This uses Meta's official WhatsApp Business Platform (Cloud API). The ordinary WhatsApp app cannot send messages to other software.
Meta may charge for some business messages; check their current pricing and number requirements.

1. At developers.facebook.com create a Business app and add the WhatsApp product. Add your shop's number.
2. Set these environment variables on the server:

| Variable | What it is |
|---|---|
| `APP_PASSWORD` | Password to open your shop app |
| `VERIFY_TOKEN` | Any secret word you make up |
| `APP_SECRET` | App settings > Basic > App secret |
| `WHATSAPP_TOKEN` | Optional: permanent access token, for the automatic "order received" reply |
| `PHONE_NUMBER_ID` | Optional: shown on the WhatsApp API setup page |

3. In WhatsApp > Configuration set Callback URL `https://your-domain/webhook` and the same verify token.
4. Subscribe to the `messages` field.
5. Send a message such as `2 kg sugar, 5 maggi` to the shop number from another phone.

Each message becomes a draft bill under **WhatsApp orders** with name, number, date, time and matched items.
Stock changes only after you check it and tap **Save bill**. Orders are imported while the app is open;
messages that arrive while it is closed wait on the server.

Matching uses product names, so name products the way customers write them. Unmatched lines are shown for you to check.
Voice notes and photos are not read.

## Printing and scanning
- USB/Bluetooth barcode scanners work like keyboards: just scan on the New bill screen.
- Printing uses your device's print window. 58mm, 80mm and A4 are in Settings.
- Bluetooth thermal printing (Chrome on Android/desktop) works only with some printer models.
- Phone camera: "Scan with camera" (live) needs HTTPS or localhost. "Take photo of barcode" also works without it.

## Limits
- One shared password; no separate staff logins.
- Not certified GST accounting software: check tax invoices and returns with your accountant.
