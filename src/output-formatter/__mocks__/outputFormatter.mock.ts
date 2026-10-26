vi.mock('../json/JsonOutputFormatter.js', () => {
  return {
    JsonOutputFormatter: vi.fn().mockImplementation(() => {
      return {
        finalize: vi.fn(),
        output: vi.fn(),
      };
    }),
  };
});

vi.mock('../text/TextOutputFormatter.js', () => {
  return {
    TextOutputFormatter: vi.fn().mockImplementation(() => {
      return {
        finalize: vi.fn(),
        output: vi.fn(),
      };
    }),
  };
});
