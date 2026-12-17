# Daily weight from the scale into Fuel Log

The Apple Health Shortcut that already posts calories to
`/api/body?kind=health` can also send today's weight. Fuel Log saves it to the
same place as a typed weigh-in, so it shows up in the weight trend.

Path: scale -> Wyze app -> Apple Health -> Shortcut -> Fuel Log.

## 1. Turn on Wyze to Apple Health (once)

1. Wyze app > tap the scale > gear icon > **Sync Data to 3rd-Party Apps** (wording varies by app version) > **Apple Health** > turn it on.
2. iPhone Settings > Health > Data Access & Devices > Wyze > allow **Weight**.
3. Step on the scale, open the Wyze app, then open Health > Browse > Body Measurements > Weight and confirm today's reading is there.

Only weigh-ins taken after this is on will sync. Older Wyze history does not backfill.

## 2. Add weight to the Shortcut

Open the Apple Health Shortcut and add one action **above** "Get Contents of URL":

1. Add **Find Health Samples**.
2. Set it to: **Find All Health Samples where Type is Weight**.
3. Add a filter: **Start Date** > **is today**.
4. **Sort by** Start Date, **Order** Latest First.
5. Turn on **Limit** and set it to **1**.

Then in **Get Contents of URL**, under the JSON request body:

1. Tap **Add new field** > **Text**.
2. Key: `weight_lb`
3. Value: tap the field, choose the **Health Samples** variable from the action above.

That's it. If you haven't weighed in today the value is blank and Fuel Log ignores it.

## Notes

- Pounds or kilograms both work. A value like `208.4 lb` or `94.5 kg` is read correctly.
- The Shortcut runs many times a day. Sending the same weight again changes nothing. A later weigh-in the same day replaces the earlier one.
- A weight Fuel Log can't read never blocks the calorie sync. It is skipped.
- Optional: send `weight_date` (YYYY-MM-DD) if the reading belongs to a different day than `date`.
