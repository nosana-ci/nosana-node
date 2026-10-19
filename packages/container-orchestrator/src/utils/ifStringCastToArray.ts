/** COPY of the node's utils.ifStringCastToArray. */
export const ifStringCastToArray = (value: string | string[]) =>
  typeof value === 'string' ? [value] : value;
