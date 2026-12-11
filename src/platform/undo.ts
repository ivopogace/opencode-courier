export async function undoOnFailure<T>(work: () => Promise<T>, undo: () => unknown): Promise<T> {
  try {
    return await work()
  } catch (error) {
    try {
      await undo()
    } catch {}
    throw error
  }
}
