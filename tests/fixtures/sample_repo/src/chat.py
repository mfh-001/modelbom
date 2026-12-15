from openai import OpenAI

client = OpenAI()
# we moved off gpt-4 last year
resp = client.chat.completions.create(model="gpt-4o", messages=[])
fallback = 'gpt-4.5-preview'
o3 = 1  # variable name, not a model
