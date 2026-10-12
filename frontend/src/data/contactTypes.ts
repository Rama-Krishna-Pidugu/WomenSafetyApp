export type PhoneContact = {
  id: string;
  name: string;
  initials: string;
  phone: string;
  relation: string;
  priority?: number;
  /** Backend contact id once saved on the server; used for update/delete (never the device contact id). */
  serverId?: string;
};
