"""Print the grep.app patterns used to pre-select lines that might hold a model id.

grep.app cuts queries off at about 64 characters, so this is two short patterns
covering the OpenAI, Anthropic and Google families instead of one pattern per
calendar prefix. They only have to be wide enough: the real matching happens
afterwards in modelbom.scan.
"""

PATTERNS = [
    r"""["'`/:=.] ?(gpt-|claude-|gemini-|o[1-9]|chatgpt-|anthropic\.)""",
    r"""["'`/:=.] ?(text-|davinci|dall-|tts|whisper|imagen-|veo-)""",
]

if __name__ == "__main__":
    for p in PATTERNS:
        print(p)
