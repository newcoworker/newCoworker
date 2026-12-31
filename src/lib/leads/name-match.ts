/**
 * Re-export: the folded name match lives in _shared so the SMS assignment
 * intercept (Deno) and the dashboard claim tool (Node) run the exact same
 * matcher. "David" must resolve to Dave Lane identically on both surfaces.
 */
export {
  matchByFoldedName,
  type FoldedNameMatch
} from "../../../supabase/functions/_shared/lead_name_match";
