export function toolError(error: any) {
  return {
    content: [{ type: "text" as const, text: `Error: ${error.message}` }],
    isError: true,
  };
}

export function withJsonTool<TArgs>(
  fn: (args: TArgs) => Promise<unknown>
): (args: TArgs) => Promise<any> {
  return async (args: TArgs) => {
    try {
      const result = await fn(args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    } catch (error: any) {
      return toolError(error);
    }
  };
}
