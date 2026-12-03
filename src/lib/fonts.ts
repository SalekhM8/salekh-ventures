import { Fraunces } from "next/font/google";

/* Used by the White House (the house page and the demo on the home page). */
export const fraunces = Fraunces({
  subsets: ["latin"],
  weight: ["300", "400"],
  style: ["normal", "italic"],
  variable: "--font-fraunces",
  display: "swap",
});

/* The Property room's serif: the same Fraunces with its optical-size axis, as the approved mock-up loads it, so that
   each heading is drawn for the size it is shown at. It takes the place of --font-fraunces inside the room only. */
export const frauncesOptical = Fraunces({
  subsets: ["latin"],
  axes: ["opsz"],
  variable: "--font-fraunces",
  display: "swap",
});
