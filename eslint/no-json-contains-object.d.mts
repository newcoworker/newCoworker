type JsonContainsReport = {
  node: unknown;
  messageId: string;
  data?: { method?: string; what?: string };
};

declare const rule: {
  meta: {
    type: string;
    messages: { jsonContains: string };
  };
  create: (context: { report: (descriptor: JsonContainsReport) => void }) => {
    CallExpression: (node: object) => void;
  };
};

export default rule;
