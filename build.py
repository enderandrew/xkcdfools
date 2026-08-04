import os

# The order matters! We load libraries first, then core logic, then game content.
files = [
    "geoip.js",
    "j.hotkeys.min.js",
    "j.browser.min.js",
    "j.konami.min.js",
    "cli.js",
    "cli.startrek.js",
    "xkcd_cli.js"
]

output_file = "xkcd_cli_all.js"

def minify_line(line):
    """
    Performs very basic minification:
    1. Trims whitespace.
    2. Removes full-line comments (//).
    3. Keeps the code safe (doesn't aggressively remove needed spaces).
    """
    stripped = line.strip()
    
    # Skip empty lines
    if not stripped:
        return ""
    
    # Skip full line comments (Careful not to remove code with // inside strings)
    if stripped.startswith("//"):
        return ""
        
    return line

try:
    with open(output_file, 'w', encoding='utf-8') as outfile:
        for fname in files:
            if os.path.exists(fname):
                print(f"Adding {fname}...")
                with open(fname, 'r', encoding='utf-8') as infile:
                    # Write a separator to prevent syntax errors between files
                    outfile.write(f"\n/* --- Source: {fname} --- */\n")
                    
                    # If the file is already minified (contains .min.), write as is
                    if ".min." in fname:
                        outfile.write(infile.read())
                    else:
                        # For non-minified files, perform light cleanup
                        for line in infile:
                            cleaned = minify_line(line)
                            if cleaned:
                                outfile.write(cleaned + "\n")
                                
                    # Ensure there is a semicolon at the end of each file to prevent
                    # errors when files are merged (e.g., if one file ends without a semicolon)
                    outfile.write(";\n")
            else:
                print(f"Warning: Could not find {fname}")

    print(f"Success! Created {output_file}")

except Exception as e:
    print(f"An error occurred: {e}")