/**
 * Indian national emergency helplines shown in Nearby help. Static, verified
 * numbers; they work without GPS or internet-based lookups.
 */

export interface Helpline {
  id: string;
  label: string;
  number: string;
  tag: string;
}

export const INDIA_HELPLINES: Helpline[] = [
  { id: "112", label: "National Emergency", number: "112", tag: "Police, fire, ambulance" },
  { id: "100", label: "Police", number: "100", tag: "Police control room" },
  { id: "101", label: "Fire", number: "101", tag: "Fire & rescue" },
  { id: "108", label: "Ambulance", number: "108", tag: "Emergency medical (102 for patient transport)" },
  { id: "1091", label: "Women Helpline", number: "1091", tag: "Women in distress" },
  { id: "181", label: "Women Helpline (Domestic)", number: "181", tag: "Counselling & shelter referral" },
];
