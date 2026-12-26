import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';

export function isImeComposing(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return Boolean(
    event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229,
  );
}

export function useImeSafeTextareaValue(
  value: string,
  onValueChange: (value: string) => void,
) {
  const [draftValue, setDraftValue] = useState(value);
  const [programmaticGeneration, setProgrammaticGeneration] = useState(0);
  const isComposingRef = useRef(false);
  const draftValueRef = useRef(value);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const programmaticGenRef = useRef(0);
  const committedGenRef = useRef(0);
  const lastDomSyncGenRef = useRef(0);

  const setValue = useCallback((nextValue: string) => {
    programmaticGenRef.current += 1;
    const nextGen = programmaticGenRef.current;
    isComposingRef.current = false;
    draftValueRef.current = nextValue;
    if (textareaRef.current && textareaRef.current.value !== nextValue) {
      textareaRef.current.value = nextValue;
    }
    setDraftValue(nextValue);
    setProgrammaticGeneration(nextGen);
    onValueChange(nextValue);
  }, [onValueChange]);
  const clear = useCallback(() => setValue(''), [setValue]);

  useEffect(() => {
    const handleWindowBlur = () => {
      if (isComposingRef.current) setValue(textareaRef.current?.value ?? draftValueRef.current);
    };
    window.addEventListener('blur', handleWindowBlur);
    return () => window.removeEventListener('blur', handleWindowBlur);
  }, [setValue]);

  useEffect(() => {
    if (!isComposingRef.current) {
      if (draftValueRef.current !== value) {
        programmaticGenRef.current += 1;
        setProgrammaticGeneration(programmaticGenRef.current);
      }
      draftValueRef.current = value;
      setDraftValue(value);
    }
  }, [value]);

  useLayoutEffect(() => {
    committedGenRef.current = programmaticGeneration;
  }, [draftValue, programmaticGeneration]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      textareaRef.current = event.currentTarget;
      committedGenRef.current = programmaticGenRef.current;
      lastDomSyncGenRef.current = programmaticGenRef.current;
      if ((event.nativeEvent as InputEvent).isComposing === false) {
        isComposingRef.current = false;
      }
      const nextValue = event.target.value;
      const previousValue = draftValueRef.current;
      const isDeleting = nextValue.length < previousValue.length;

      draftValueRef.current = nextValue;
      setDraftValue(nextValue);

      if (!isComposingRef.current || isDeleting) {
        onValueChange(nextValue);
      }
    },
    [onValueChange],
  );

  const handleCompositionStart = useCallback(() => {
    committedGenRef.current = programmaticGenRef.current;
    lastDomSyncGenRef.current = programmaticGenRef.current;
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      textareaRef.current = event.currentTarget;
      committedGenRef.current = programmaticGenRef.current;
      lastDomSyncGenRef.current = programmaticGenRef.current;
      const nextValue = event.currentTarget.value;
      isComposingRef.current = false;
      draftValueRef.current = nextValue;
      setDraftValue(nextValue);
      onValueChange(nextValue);
    },
    [onValueChange],
  );

  const handleBlur = useCallback(
    (event: FocusEvent<HTMLTextAreaElement>) => {
      textareaRef.current = event.currentTarget;
      const wasComposing = isComposingRef.current;
      isComposingRef.current = false;

      // Guard against blur firing after a programmatic setValue('') before React
      // flushes the new controlled value (or without subsequent user input), so
      // stale DOM content such as '/' is never written back into state.
      if (
        !wasComposing &&
        (programmaticGenRef.current !== committedGenRef.current ||
          programmaticGenRef.current > lastDomSyncGenRef.current)
      ) {
        return;
      }

      const nextValue = event.currentTarget.value;
      if (!wasComposing && nextValue === draftValueRef.current) {
        return;
      }
      draftValueRef.current = nextValue;
      setDraftValue(nextValue);
      onValueChange(nextValue);
    },
    [onValueChange],
  );

  return {
    value: draftValue,
    setValue,
    clear,
    isComposingRef,
    onChange: handleChange,
    onCompositionStart: handleCompositionStart,
    onCompositionEnd: handleCompositionEnd,
    onBlur: handleBlur,
  };
}
