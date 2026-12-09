/** Internal identity loaded from a signed capture and its canonical committed decision. */
export interface PostTurnMaintenanceScope {
  workspace_id:string;
  contact_id:string;
  batch_id:string;
  decision_id:string;
  created_after:string;
}
