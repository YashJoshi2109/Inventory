RAID LAB INVENTORY LEDGER - DESKTOP PROGRAM
===========================================

WHAT TO DO (WINDOWS)
--------------------
1. Unzip this folder anywhere you can write to. Your Desktop is fine.
   Do not run it from inside the zip.
2. Double-click  InventoryLedger.exe
3. Type your name. The Scan screen opens with the scan box ready. Scan.

There is nothing to install. No Python. No browser. No admin rights. No internet
unless you turn on cloud sync (see CLOUD SYNC below).
The first start takes a few seconds while the program unpacks itself.


IF WINDOWS WARNS YOU
--------------------
The exe is not code-signed, so SmartScreen may say "Windows protected your PC".
Click "More info", then "Run anyway".


MACOS
-----
Open the .dmg and drag "Inventory Ledger" into Applications (or anywhere).
The app is not signed by an Apple developer account, so the first time:
  right-click (or Control-click) the app, choose Open, then Open again.
On macOS 15 and later, if there is no Open button: try to open it once, then
go to System Settings > Privacy & Security and click "Open Anyway".
After that it opens normally.


USING IT
--------
Scan     A USB barcode scanner types into the box and presses Enter, so leave
         the box focused and scan. Scan a shelf label (LOC-BACK-A1), then the
         items on it. CMD-CHECKOUT / CMD-RETURN / CMD-DONE from the station
         sheet switch mode.
Status   Where everything is right now, recomputed from the ledgers each time.
Items    Register an item. Description is the only required field.
Log      Every scan, in order. Nothing here is edited or deleted; corrections
         are new rows.
Sync     The shared OneDrive folder ("Choose folder..."), Sync now, the
         conflict queue, and the admin PIN actions (void, amend, checkpoint).
Health   Unknown scans, conflicts, and a count of network requests. With cloud
         sync off it should say zero: the program then never uses the network.


YOUR DATA
---------
Windows: in the data folder beside InventoryLedger.exe.
macOS:   ~/Library/Application Support/Inventory Ledger/data
           (in Finder: Go > Go to Folder..., paste that path)

  items_<device>.csv   the item ledger      (opens in Excel)
  log_<device>.csv     the event ledger     (opens in Excel)
  synced/              other laptops' ledgers, copied in by Sync
  synced/cloud/        other devices' rows, copied in from the cloud (if on)
  profile/             the program's own cache; safe to delete when closed

config.ini, beside data/, holds this computer's device id, the sync folder and
the admin PIN (salted and hashed). Help > Where Is My Data? shows the paths.

Back up by copying the data folder. Never edit a ledger by hand.
Moving to a new computer: copy the whole folder, but delete config.ini first
unless the old computer will never be used again - two computers with one
device id write clashing rows.


CLOUD SYNC (OPTIONAL, OFF UNTIL YOU TURN IT ON)
-----------------------------------------------
Sync tab > Cloud sync: type your SEAR Lab username and password once and click
"Connect to cloud". From then on, whenever this computer has internet, it sends
its own scans to the lab's cloud and brings in everyone else's (phones too),
every minute or so and right after a scan. The CSV files and the sync folder
keep working exactly as before, and with no internet nothing changes: scans
wait on disk and go up later. The password is not kept; config.ini keeps a
token that can only add this computer's own rows. The top bar says
"cloud: off", "cloud: offline" or "cloud: last synced <time>". "Disconnect"
turns it off and cancels the token in the cloud.


ADMIN PIN
---------
File > Set Admin PIN... sets it (at least 4 characters). Changing it later needs
the current PIN. Five wrong PINs in a row lock admin actions for 30 seconds.
