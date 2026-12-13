# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Hides the stevin_ink library, for the journey's step without it.

stevin-ink is a dependency of the gateway, so its environment always has the
library. Put first on PYTHONPATH, this package is found before the installed
one and refuses to import, as a missing library would: the ink worker then
answers as it does where the library is not installed.
"""

raise ImportError("No module named 'stevin_ink' (hidden by test/fixtures/stevin-ink-absent)", name="stevin_ink")
