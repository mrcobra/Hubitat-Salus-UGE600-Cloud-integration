# Salus iT600 → Hubitat Setup Guide

Complete setup instructions for connecting Salus iT600 thermostats (via UGE600 / UG800 gateway on post-2025 firmware) to Hubitat, via a Node.js cloud proxy.

## Prerequisites

- A Windows PC (or any machine running Node.js) that stays on all the time, on the same LAN as your Hubitat
- Node.js LTS installed — https://nodejs.org (click the LTS button)
- Your Salus Premium Lite app email and password
- Hubitat Elevation hub

## Files required

Keep these files together — they're the complete integration:

| File | Where it goes |
|---|---|
| `salus-cloud-proxy.js` | On the Windows PC, in e.g. `C:\salusproxy\` |
| `SalusIT600ParentDriver.groovy` | Installed in Hubitat as a driver |
| `SalusIT600ChildDriver.groovy` | Installed in Hubitat as a driver |

---

## Part 1 — Set up the proxy on the Windows PC

### Step 1: Install Node.js

Download the **LTS** installer from nodejs.org and run it, clicking **Next** through everything. After install, **restart the Command Prompt** (or reboot) so the PATH picks up `node` and `npm`.

Verify in Command Prompt:
```
node --version
npm --version
```
Both should print version numbers.

### Step 2: Create the proxy folder

Create a folder for the proxy, e.g.:
```
C:\salusproxy\
```

Place `salus-cloud-proxy.js` in that folder.

### Step 3: Install the three npm packages

Open Command Prompt, `cd` to the folder, and run:
```
cd C:\salusproxy
npm install amazon-cognito-identity-js aws-iot-device-sdk node-fetch@2
```

You should see "added 54 packages" or similar. Deprecation warnings are harmless.

### Step 4: Configure your credentials

Open `salus-cloud-proxy.js` in Notepad. Near the top, edit these two lines:

```js
const SALUS_EMAIL    = 'your-email@example.com';
const SALUS_PASSWORD = 'your-password';
```

Save the file.

### Step 5: Allow through Windows Firewall

Open Command Prompt **as Administrator** (right-click → Run as administrator) and run:
```
netsh advfirewall firewall add rule name="Salus Proxy" dir=in action=allow protocol=TCP localport=2080
```

### Step 6: Test the proxy

In a normal Command Prompt:
```
cd C:\salusproxy
node salus-cloud-proxy.js
```

You should see:
```
============================================================
  Salus iT600 Cloud Proxy
============================================================
  Email : your-email@example.com
  Port  : 2080
============================================================
[AUTH] Cognito login successful
[POLL] Retrieved N devices from M gateway(s)
  READY. Hubitat can now connect.
============================================================
```

Leave this Command Prompt window open. If it closes, the proxy stops.

### Step 7 (optional): Run on Windows startup

Press **Windows+R**, type `shell:startup`, press Enter. In that folder create a file `salus-proxy.bat` containing:
```
@echo off
cd C:\salusproxy
node salus-cloud-proxy.js
```

After next reboot, the proxy starts automatically.

### Step 8: Note down your PC's IP address

In Command Prompt run:
```
ipconfig
```
Note the **IPv4 Address** line under your active adapter. Hubitat needs this.

---

## Part 2 — Install the Hubitat drivers

### Step 1: Install the child driver first

In Hubitat admin:
1. **Drivers Code → + New Driver**
2. Delete the template code
3. Paste the contents of `SalusIT600ChildDriver.groovy`
4. Click **Save**
5. Confirm you see **Salus iT600 Cloud - Child** in the saved drivers list

### Step 2: Install the parent driver

Same process for the parent:
1. **Drivers Code → + New Driver**
2. Delete the template
3. Paste contents of `SalusIT600ParentDriver.groovy`
4. Click **Save**
5. Confirm **Salus iT600 Cloud - Parent** appears in the list

### Step 3: Create the parent device

1. **Devices → + Add Device → Virtual**
2. **Device Name**: something like `Salus Hub`
3. **Type**: select **Salus iT600 Cloud - Parent** from the dropdown
4. Click **Save Device**

### Step 4: Configure the parent

On the parent device's page, set:
- **Proxy PC IP Address**: your Windows PC IP from Part 1 Step 8
- **Proxy Port**: `2080`
- **Refresh Interval**: `60` seconds (don't go below 30)
- **Only create children for thermostats**: ON (unless you want smart plugs and sensors too)
- Click **Save Preferences**

### Step 5: Discover and create child devices

Click the **Create Child Devices** command button on the parent device page.

Open **Logs** in Hubitat. You should see:
```
Salus Hub: created child 'Hall' (id=cb515852-...)
Salus Hub: created child 'Living Room' (id=...)
...
Salus Hub: createChildDevices done. Created=N, Skipped=M, Total things=X
```

### Step 6: Verify children work

Go back to **Devices**. You should see one new child device per thermostat. Click one and check:
- Current temperature shows a value
- Setpoint shows a value
- **Set Heating Setpoint** command changes the temperature
- Mode shows `heat`, operating state shows `heating` or `idle`

---

## Using the thermostats

Each child device has:
- **Standard thermostat tile** on the Hubitat Dashboard
- **setHeatingSetpoint(N)** — set the target temperature
- **heat / off** — set the system mode
- **setHoldSchedule** — follow the Salus schedule
- **setHoldManual** — hold the current setpoint indefinitely
- **setHoldAway** — frost protection (7°C)

All work like any other Hubitat thermostat in automations.

---

## Troubleshooting

### "Cannot reach proxy" errors in Hubitat logs

- Is the proxy Command Prompt window still open and running?
- Did you allow port 2080 through Windows Firewall (Part 1 Step 5)?
- Is the Proxy IP correct (from `ipconfig`, not `192.168.x.1` which is usually the router)?

### Proxy says "Cognito login failed"

- Email or password wrong — check by logging into the Salus app with the same credentials
- If the Salus account has MFA enabled, this proxy doesn't support it. Either disable MFA or create a second account and share devices to it

### Proxy says "ECONNRESET" or MQTT connection fails

- AWS IoT credentials expire every hour. The proxy refreshes them automatically. If you see persistent errors, stop the proxy (Ctrl+C) and restart it
- Salus cloud outage — check status with the official Salus app

### Children not created or missing thermostats

- Click **List Devices** on the parent to see what the proxy can see
- If the device you want isn't in the list, check it's visible and working in the Salus Premium Lite app
- If your thermostat is a fan-coil (FC600) or non-standard model, adjust the filter logic in the parent driver

### Hubitat throws "Cannot read write-only property"

You have a stale cached version of the parent driver. Hubitat → Drivers Code → Salus iT600 Cloud - Parent → paste a fresh copy of the full code → Save.

### Temperature shows 0 or nothing

The shadow data for that device might be missing. Click **Refresh** on the parent once, wait 10 seconds, it should populate. If still blank, click **List Devices** and check the logs show `properties` for that device.

---

## Maintenance

- **Credentials stored in plain text** in `salus-cloud-proxy.js`. If this PC is shared, right-click the file → Properties → Security → restrict permissions to your user only
- **Polling is 60s by default**. Don't set it below 30s. The Salus cloud is fine with it, but you don't gain much
- **Salus can break this at any time** by changing their cloud API. If it stops working, check the Peterka35 repo for updates: https://github.com/Peterka35/salus-it600-cloud
- **Restart the proxy monthly** just in case — or don't, it's stateless and recovers from most issues automatically

## Reinstalling / cleaning up

To completely remove:
1. On the parent device click **Delete All Children**
2. Delete the parent device
3. Delete both drivers from Drivers Code
4. Stop the proxy (Ctrl+C in its Command Prompt)
5. Delete `C:\salusproxy\` folder

To just reset the children (e.g. if you added new thermostats to Salus):
1. Click **Delete All Children** on the parent
2. Click **Create Child Devices** to regenerate them
